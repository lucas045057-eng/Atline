import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import {
  client, ndJsonStream, PROTOCOL_VERSION, RequestError,
  type ClientCapabilities, type ClientConnection, type ClientContext, type NewSessionRequest, type SessionConfigOption,
} from '@agentclientprotocol/sdk';
import type { Agent, NativeSkill } from '@z/shared';
import { AcpBridge } from '../mcp/acpBridge.js';
import { applyProviderDefaults, resolveProviderCommand } from '../services/providerRegistry.js';
import { readAcpFile, writeAcpFile } from '../utils/acpFiles.js';
import { cliEnvironment, killOrphans, killTree } from '../utils/cliProcess.js';
import {
  fromWslPath, isPosixPath, isWindowsDrivePath, resolveWslCommand, stripWslNotice, toWslPath, wslSpawnArgs,
} from '../utils/wsl.js';
import { AcpTurn, acpAllowOption, checkAcpRegion } from './acpTurn.js';
import type { IsolatedRunRequest, IsolatedRunResult, AdapterRunContext, AgentAdapter } from './agentAdapter.js';
import { cliInput, runtimeSkill } from './cliInput.js';
import { count, measurement } from './usage.js';

const tokenAmount = String.raw`(\d+(?:,\d{3})*(?:\.\d+)?)([km]?)`;
const usagePair = new RegExp(
  String.raw`(?:^|context|tokens?|usage|上下文)[:：\s]*${tokenAmount}\s*(?:/|of)\s*${tokenAmount}\b(?![,.]\d)`, 'im',
);

function usageCount(value: string, suffix: string) {
  const unit = suffix.toLowerCase();
  const scale = unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1;
  return count(Math.round(Number(value.replaceAll(',', '')) * scale));
}

function key(agent: Agent) {
  const { command, args = [], providerId, model, wslDistro } = agent.adapterConfig;
  return JSON.stringify([agent.id, agent.workspacePath, command, args, providerId, model, wslDistro, agent.segmentIndex]);
}

function fileCapabilities(cwd: string, wslDistro?: string): ClientCapabilities {
  return wslDistro && isPosixPath(cwd) ? {} : { fs: { readTextFile: true, writeTextFile: true } };
}

function hostPath(cwd: string, path: string, wslDistro?: string) {
  if (!wslDistro) return path;
  if (isWindowsDrivePath(cwd)) {
    if (!isPosixPath(path)) return path;
    const mapped = fromWslPath(path);
    if (mapped) return mapped;
  }
  throw new Error('WSL 内部文件需由 Linux CLI 直接访问');
}

function spawnPeer(cwd: string, command: string, args: string[], env: NodeJS.ProcessEnv, wslDistro?: string) {
  if (wslDistro) env.WSL_UTF8 = '1';
  const launch = wslDistro ? wslSpawnArgs(wslDistro, cwd, command, args) : resolveProviderCommand(command, env);
  return spawn(launch.file, wslDistro ? launch.args : [...launch.args, ...args], {
    cwd: wslDistro ? undefined : cwd, env, shell: false, windowsHide: true,
    detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
  });
}

async function stopPeer(child: ChildProcessWithoutNullStreams, startedAt: number, exited: Promise<void>, close: () => void) {
  const killing = child.exitCode === null && child.signalCode === null
    ? killTree(child) : killOrphans(child, startedAt);
  close();
  await killing;
  // A detached descendant may retain copies of its launcher's pipe handles.
  child.stdin.destroy();
  child.stdout.destroy();
  child.stderr.destroy();
  await exited;
}

async function applySessionModel(
  peer: ClientContext, sessionId: string, configOptions: SessionConfigOption[] | null | undefined, requestedModel?: string,
) {
  if (!requestedModel?.trim() || !configOptions?.length) return;
  const modelOption = configOptions.find(option =>
    option.type === 'select' && (option.category === 'model' || option.id === 'model'));
  if (modelOption?.type !== 'select') return;

  const options = modelOption.options.flatMap(entry => 'options' in entry ? entry.options : [entry]);
  let target = requestedModel;
  if (!options.some(entry => entry.value === requestedModel)) {
    const matches = options.filter(entry => entry.value.endsWith('/' + requestedModel));
    if (matches.length === 1) target = matches[0]!.value;
  }
  if (target === modelOption.currentValue) return target;
  try {
    await peer.request('session/set_config_option', { sessionId, configId: modelOption.id, value: target });
  } catch (error) {
    throw new Error('ACP 切换模型失败（' + target + '）：' + (error instanceof Error ? error.message : String(error)));
  }
  return target;
}

class AcpEntry {
  private readonly startedAt = Date.now();
  private readonly bridge = new AcpBridge();
  readonly connection: ClientConnection;
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<void>;
  sessionId?: string;
  private actualModel?: string;
  private turn?: AcpTurn;
  private listener?: AdapterRunContext['onUsage'];
  private measured = false;
  private maintenance?: string;
  private canQuery = false;
  private usage?: ReturnType<typeof measurement>['usage'];
  private commands?: { sessionId: string; skills: NativeSkill[] };
  private log?: AdapterRunContext['onLog'];

  constructor(readonly key: string, readonly cwd: string, command: string, args: string[], private readonly wslDistro?: string) {
    const env = cliEnvironment(process.env, wslDistro ? undefined : this.bridge.secret);
    const child = this.child = spawnPeer(cwd, command, args, env, wslDistro);
    this.exited = new Promise(done => child.once('close', () => done()));
    const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
    this.connection = client()
      .onNotification('session/update', ({ params }) => {
        const { sessionId, update } = params;
        if (this.sessionId && sessionId !== this.sessionId) return;
        if (update.sessionUpdate === 'usage_update') {
          if (this.sessionId && count(update.used) !== undefined && count(update.size)) this.report(update.used, update.size);
          return;
        }
        if (this.maintenance !== undefined) {
          if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
            this.maintenance = (this.maintenance + update.content.text).slice(-8192);
          }
          return;
        }
        if (update.sessionUpdate === 'available_commands_update') {
          this.canQuery = update.availableCommands.some(command => /^\/?usage$/i.test(command.name));
          const skills = update.availableCommands.flatMap(({ name, description }) =>
            runtimeSkill(this.redact(name), this.redact(description)) ?? []);
          this.commands = { sessionId, skills };
          this.turn?.reportCommands(skills);
          return;
        }
        // session/load replays earlier messages before resolving. Only publish the active prompt.
        this.turn?.update(update);
      })
      .onRequest('session/request_permission', ({ params, signal }) =>
        this.active(params.sessionId).requestPermission(params, signal))
      .onRequest('fs/read_text_file', ({ params, signal }) => {
        const turn = this.active(params.sessionId);
        return readAcpFile(cwd, { ...params, path: hostPath(cwd, params.path, wslDistro) },
          AbortSignal.any([signal, turn.signal]), turn.fileOptions);
      })
      .onRequest('fs/write_text_file', ({ params, signal }) =>
        this.active(params.sessionId).write({ ...params, path: hostPath(cwd, params.path, wslDistro) }, signal))
      .connect(stream);
    const fail = (error: Error) => this.connection.close(error);
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.once('exit', code => fail(new Error('ACP 进程退出 (' + code + ')')));
    const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
    lines.on('error', fail);
    lines.on('line', (line: string) => {
      if (wslDistro && !stripWslNotice(line)) return;
      this.log?.(this.redact(line) + '\n');
    });
  }

  redact(text: string) { return text.replaceAll(this.bridge.secret, '[redacted]'); }

  private active(sessionId: string) {
    if (!this.turn || this.turn.signal.aborted || sessionId !== this.sessionId) throw new Error('ACP 会话未运行');
    return this.turn;
  }

  private async initialize(ctx: AdapterRunContext) {
    const peer = this.connection.agent;
    const init = await peer.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: fileCapabilities(this.cwd, this.wslDistro),
      clientInfo: { name: 'z', title: 'Atline', version: '0.1.0' },
    });
    if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error('不支持此 ACP 协议版本');
    const session: NewSessionRequest = {
      cwd: this.wslDistro ? toWslPath(this.cwd) : this.cwd,
      mcpServers: this.bridge.scope ? [await this.bridge.open(this.connection.signal)] : [],
    };
    const sessionId = ctx.ephemeralSession ? null : ctx.agent.sessionRef;
    const loading = sessionId && init.agentCapabilities?.loadSession;
    const systemLayer = !!init.agentCapabilities?.sessionCapabilities?.systemPrompt;
    const input = cliInput(loading ? ctx : { ...ctx, promptState: undefined }, 'acp', systemLayer);
    if (input.appendSystemPrompt) session.systemPrompt = {
      mode: 'append', content: [{ type: 'text', text: input.appendSystemPrompt }],
    };
    const opened = sessionId && loading
      ? { ...await peer.request('session/load', { ...session, sessionId }), sessionId }
      : await peer.request('session/new', session);
    if (!opened.sessionId.trim()) throw new Error('ACP 未返回会话标识');
    this.sessionId = opened.sessionId;
    this.actualModel = await applySessionModel(peer, this.sessionId, opened.configOptions, ctx.agent.adapterConfig.model);
    if (!ctx.ephemeralSession) ctx.onSessionRef?.(this.sessionId);
    return input.stdin;
  }

  private report(used: number, size: number) {
    this.measured = true;
    const update = measurement(used, size, 'provider_reported', { model: this.actualModel });
    this.usage = update.usage;
    this.listener?.(update);
  }

  private async queryUsage(sessionId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    this.maintenance = '';
    const timeout = setTimeout(() => this.connection.close(), 8000);
    try {
      await this.connection.agent.request('session/prompt', {
        sessionId, prompt: [{ type: 'text', text: '/usage' }],
      }, { cancellationSignal: signal, stopWaitingOnCancel: true });
      if (signal.aborted || this.measured) return;
      const pair = this.maintenance.match(usagePair);
      if (!pair) return;
      const used = usageCount(pair[1]!, pair[2]!);
      const size = usageCount(pair[3]!, pair[4]!);
      if (size && used !== undefined && used <= size) this.report(used, size);
    } catch {
      signal.throwIfAborted();
    } finally {
      clearTimeout(timeout);
      this.maintenance = undefined;
    }
  }

  async prompt(ctx: AdapterRunContext) {
    this.log = ctx.onLog;
    this.bridge.scope = this.wslDistro ? undefined : ctx.mcp;
    try {
      const text = this.sessionId ? cliInput(ctx, 'acp').stdin : await this.initialize(ctx);
      this.listener = ctx.onUsage;
      this.measured = false;
      this.usage = undefined;
      ctx.signal.throwIfAborted();
      const sessionId = this.sessionId!;
      const turn = this.turn = new AcpTurn(ctx, this.cwd, this.bridge.secret);
      if (this.commands?.sessionId === sessionId) turn.reportCommands(this.commands.skills);
      const result = await this.connection.agent.request('session/prompt', {
        sessionId, prompt: [{ type: 'text', text }],
      }).catch((error: unknown) => {
        turn.checkRegion(error instanceof Error ? error.message : String(error));
        throw error;
      });
      const replyText = turn.finish();
      if (result.stopReason === 'cancelled') throw new Error('ACP 已取消本次操作');
      if (!ctx.ephemeralSession && this.canQuery && !this.measured) {
        this.closeTurn();
        await this.queryUsage(sessionId, ctx.signal);
        ctx.signal.throwIfAborted();
      }
      return { replyText, sessionRef: ctx.ephemeralSession ? null : sessionId, usage: this.usage };
    } finally {
      this.closeTurn();
    }
  }

  private closeTurn() {
    this.turn?.close();
    this.turn = undefined;
    this.log = undefined;
    this.bridge.scope = undefined;
  }

  async stop() {
    this.listener = undefined;
    // Start taskkill while the launcher still owns its descendants.
    await stopPeer(this.child, this.startedAt, this.exited, () => {
      this.connection.close();
      this.bridge.close();
    });
  }
}

export class AcpAdapter implements AgentAdapter {
  private readonly entries = new Map<string, AcpEntry>();
  private readonly stopping = new Map<string, Promise<void>>();

  private current(agent: Agent) {
    const entry = this.entries.get(agent.id);
    if (entry && !entry.connection.signal.aborted && entry.key === key(agent)
      && entry.sessionId === agent.sessionRef) return entry;
  }

  async runIsolated({
    agent, cwd, prompt, signal, permissionMode = 'safe_approval',
  }: IsolatedRunRequest): Promise<IsolatedRunResult> {
    signal.throwIfAborted();
    const binding = applyProviderDefaults({ adapterType: agent.adapterType, adapterConfig: agent.adapterConfig });
    const { command, args = [], wslDistro } = binding.adapterConfig;
    if (!command) throw new Error('请填写 ACP 启动命令');
    const [binary, argv] = wslDistro ? await resolveWslCommand(wslDistro, command, args) : [command, args];
    signal.throwIfAborted();
    const started = Date.now();
    const child = spawnPeer(cwd, binary, argv, cliEnvironment(), wslDistro);
    const exited = new Promise<void>(done => child.once('close', () => done()));
    let sessionId: string | undefined;
    let replyText = '';
    let diagnostic = '';
    const automatic = permissionMode === 'trust_workspace' || permissionMode === 'full_access';
    const fileOptions = { allowOutsideWorkspace: permissionMode === 'full_access' };
    const active = (id: string) => automatic && !!sessionId && id === sessionId && !signal.aborted;
    const filePath = (id: string, path: string) => {
      if (!active(id)) throw new RequestError(-32000, '自主活动禁止访问本地文件');
      return hostPath(cwd, path, wslDistro);
    };
    const connection = client()
      .onNotification('session/update', ({ params }) => {
        const { update } = params;
        if (sessionId && params.sessionId === sessionId && update.sessionUpdate === 'agent_message_chunk'
          && update.content.type === 'text') replyText += update.content.text;
      })
      .onRequest('session/request_permission', async ({ params, signal: requestSignal }) => {
        const choice = active(params.sessionId) && !requestSignal.aborted
          ? acpAllowOption(params.options, permissionMode, permissionMode)
          : params.options.find(option => option.kind === 'reject_once');
        return choice ? { outcome: { outcome: 'selected' as const, optionId: choice.optionId } }
          : { outcome: { outcome: 'cancelled' as const } };
      })
      .onRequest('fs/read_text_file', ({ params, signal: requestSignal }) =>
        readAcpFile(cwd, { ...params, path: filePath(params.sessionId, params.path) },
          AbortSignal.any([signal, requestSignal]), fileOptions))
      .onRequest('fs/write_text_file', async ({ params, signal: requestSignal }) => {
        await writeAcpFile(cwd, { ...params, path: filePath(params.sessionId, params.path) },
          AbortSignal.any([signal, requestSignal]), fileOptions);
        return {};
      })
      .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
    const fail = (error: Error) => connection.close(error);
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stderr.on('error', fail).setEncoding('utf8').on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-2048); });
    child.once('exit', code => fail(new Error('ACP 进程退出 (' + code + ')')));
    let stopping: Promise<void> | undefined;
    const stop = () => stopping ??= stopPeer(child, started, exited, () => connection.close());
    const abort = () => { void stop(); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const peer = connection.agent;
      const init = await peer.request('initialize', {
        protocolVersion: PROTOCOL_VERSION, clientCapabilities: automatic ? fileCapabilities(cwd, wslDistro) : {},
      });
      if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error('不支持此 ACP 协议版本');
      const created = await peer.request('session/new', { cwd: wslDistro ? toWslPath(cwd) : cwd, mcpServers: [] });
      sessionId = created.sessionId;
      if (!sessionId.trim()) throw new Error('ACP 未返回会话标识');
      await applySessionModel(peer, sessionId, created.configOptions, binding.adapterConfig.model);
      const result = await peer.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] });
      signal.throwIfAborted();
      if (result.stopReason === 'cancelled') throw new Error('ACP 已取消本次操作');
      checkAcpRegion(binding, replyText);
      return { replyText };
    } catch (error) {
      signal.throwIfAborted();
      checkAcpRegion(binding, replyText + '\n' + diagnostic + '\n' + String(error));
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
      await stop();
    }
  }

  async run(ctx: AdapterRunContext) {
    const { agent, signal } = ctx;
    signal.throwIfAborted();
    const { cwd } = cliInput(ctx, 'acp');
    let entry = ctx.ephemeralSession ? undefined : this.current(agent);
    if (!entry) {
      if (!ctx.ephemeralSession) await this.disposeAgent(agent.id);
      signal.throwIfAborted();
      const { command, args = [], wslDistro } = applyProviderDefaults(agent).adapterConfig;
      if (!command) throw new Error('请填写 ACP 启动命令');
      const [binary, argv] = wslDistro ? await resolveWslCommand(wslDistro, command, args) : [command, args];
      signal.throwIfAborted();
      entry = new AcpEntry(key(agent), cwd, binary, argv, wslDistro);
      if (!ctx.ephemeralSession) {
        this.entries.set(agent.id, entry);
        void entry.connection.closed.then(() => {
          if (this.entries.get(agent.id) === entry) return this.disposeAgent(agent.id);
        });
      }
    }
    let stopping: Promise<void> | undefined;
    const stop = () => stopping ??= ctx.ephemeralSession ? entry.stop() : this.disposeAgent(agent.id);
    const abort = () => { void stop(); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await entry.prompt(ctx);
    } catch (error) {
      await stop();
      signal.throwIfAborted();
      throw new Error(entry.redact(error instanceof Error ? error.message : String(error)));
    } finally {
      signal.removeEventListener('abort', abort);
      if (ctx.ephemeralSession) await stop();
    }
  }

  disposeAgent(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return this.stopping.get(id) ?? Promise.resolve();
    this.entries.delete(id);
    const stopped = entry.stop().finally(() => this.stopping.delete(id));
    this.stopping.set(id, stopped);
    return stopped;
  }

  async closeAll() {
    await Promise.all([...new Set([...this.entries.keys(), ...this.stopping.keys()])].map(id => this.disposeAgent(id)));
  }
}

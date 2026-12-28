import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { providerReasoningEfforts, type PermissionMode } from '@z/shared';
import { type CliOptions, runCli } from '../utils/cliProcess.js';
import { toWslPath } from '../utils/wsl.js';
import type { IsolatedRunRequest, IsolatedRunResult, AgentAdapter, AdapterRunContext, AdapterRunResult } from './agentAdapter.js';
import { cliInput, readEvent, runtimeSkill } from './cliInput.js';
import { CliTempFiles } from './cliTempFiles.js';
import { count, measurement } from './usage.js';

const permissionModes: Record<PermissionMode, string> = {
  safe_approval: 'plan',
  trust_workspace: 'acceptEdits',
  full_access: 'bypassPermissions',
};
const isolatedWorkspaceTools = 'Bash,PowerShell,Read,Edit,Write,Glob,Grep,WebSearch,WebFetch';
const workspaceTools = isolatedWorkspaceTools + ',Skill';

function claudeArgs(mode: PermissionMode) {
  return ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', permissionModes[mode]];
}

const assistantMessage = z.object({
  content: z.array(z.object({
    type: z.string(), name: z.string().optional(), text: z.string().optional(),
    input: z.object({ plan: z.unknown().optional() }).optional(),
  })),
});

export class ClaudeCodeAdapter implements AgentAdapter {
  constructor(private readonly options: CliOptions = {}) {}

  async runIsolated({ agent, cwd, prompt, signal, permissionMode = 'safe_approval' }: IsolatedRunRequest): Promise<IsolatedRunResult> {
    signal.throwIfAborted();
    const { model, reasoningEffort, wslDistro } = agent.adapterConfig;
    const args = claudeArgs(permissionMode);
    if (permissionMode === 'safe_approval') args.push('--tools', '');
    if (permissionMode === 'trust_workspace') args.push('--allowedTools', isolatedWorkspaceTools);
    args.push('--no-session-persistence');
    let dir: string | undefined;
    try {
      if (permissionMode !== 'full_access') {
        dir = await mkdtemp(join(this.options.tempDir ?? tmpdir(), 'z-isolated-'));
        const config = join(dir, 'mcp.json');
        await writeFile(config, JSON.stringify({ mcpServers: {} }), { flag: 'wx', mode: 0o600 });
        args.push('--strict-mcp-config', '--mcp-config', wslDistro ? toWslPath(config) : config);
      }
      if (model) args.push('--model', model);
      if (reasoningEffort && providerReasoningEfforts.claude_code.includes(reasoningEffort)) args.push('--effort', reasoningEffort);
      let replyText = '';
      const onLog = () => {};
      await runCli('claude', this.options, { args, cwd, wslDistro, signal, stdin: prompt, onLog, onLine(line) {
        const event = readEvent(line, onLog);
        if (event.type === 'assistant') {
          const blocks = assistantMessage.safeParse(event.message).data?.content;
          replyText = blocks?.filter(block => block.type === 'text').map(block => block.text).join('\n') || replyText;
        } else if (event.type === 'result') {
          if (event.is_error || String(event.subtype).startsWith('error')) {
            throw new Error(String(event.result || event.errors || 'Claude 运行失败'));
          }
          if (typeof event.result === 'string' && event.result) replyText = event.result;
        }
      } });
      return { replyText };
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  async run(ctx: AdapterRunContext): Promise<AdapterRunResult> {
    ctx.signal.throwIfAborted();
    const input = cliInput(ctx, 'claude_code');
    const safe = ctx.permissionMode === 'safe_approval';
    const args = claudeArgs(ctx.permissionMode);
    const allowedTools = ctx.permissionMode === 'trust_workspace' ? [workspaceTools] : [];
    const { model, reasoningEffort } = ctx.agent.adapterConfig;
    if (model) args.push('--model', model);
    if (reasoningEffort && providerReasoningEfforts.claude_code.includes(reasoningEffort)) args.push('--effort', reasoningEffort);
    if (safe) args.push('--tools', 'Read,Glob,Grep,WebSearch,WebFetch,ExitPlanMode');
    let sessionRef = ctx.ephemeralSession ? null : ctx.agent.sessionRef ?? randomUUID();
    let confirmed = Boolean(sessionRef && ctx.agent.sessionRef);
    if (sessionRef) {
      args.push(confirmed ? '--resume' : '--session-id', sessionRef);
      if (!confirmed) ctx.onSessionRef?.(sessionRef);
    } else args.push('--no-session-persistence');
    let usage: AdapterRunResult['usage'];
    let used: number | null = null;
    const seen = new Set<string>();

    let replyText = '';
    let needsApproval: AdapterRunResult['needsApproval'];
    const files = new CliTempFiles(this.options.tempDir);
    const onLine = (line: string) => {
      const event = readEvent(files.redact(line), ctx.onLog);
      if (event.type === 'system' && event.subtype === 'init' && Array.isArray(event.skills)) {
        ctx.onNativeCommands?.(event.skills.flatMap(name => typeof name === 'string' ? runtimeSkill(name) ?? [] : []));
      }
      if (event.session_id || event.type === 'assistant') confirmed = true;
      if (!ctx.ephemeralSession && typeof event.session_id === 'string' && event.session_id && event.session_id !== sessionRef) {
        sessionRef = event.session_id;
        ctx.onSessionRef?.(sessionRef);
      }
      if (event.type === 'assistant' && !event.parent_tool_use_id) {
        const message = z.object({ id: z.string().optional(), usage: z.object({ input_tokens: z.int().nonnegative(),
          cache_read_input_tokens: z.int().nonnegative().optional(), cache_creation_input_tokens: z.int().nonnegative().optional(),
        }) }).safeParse(event.message).data;
        if (message && (!message.id || !seen.has(message.id))) {
          if (message.id) seen.add(message.id);
          used = message.usage.input_tokens + (message.usage.cache_read_input_tokens ?? 0) + (message.usage.cache_creation_input_tokens ?? 0);
          ctx.onUsage?.(measurement(used, null, 'last_model_request', { model }));
        }
      }
      if (event.type === 'result') {
        const models = z.record(z.string(), z.object({ contextWindow: z.int().positive().optional() })).safeParse(event.modelUsage).data;
        const selected = model && models?.[model] ? model : Object.keys(models ?? {})[0] ?? model;
        const tokens = z.record(z.string(), z.unknown()).safeParse(event.usage).data;
        if (tokens || used !== null || models) {
          const inputTokens = count(tokens?.input_tokens);
          const cachedInputTokens = count(tokens?.cache_read_input_tokens);
          const cacheCreationTokens = count(tokens?.cache_creation_input_tokens);
          const outputTokens = count(tokens?.output_tokens);
          const totalTokens = inputTokens === undefined ? undefined : inputTokens + (cachedInputTokens ?? 0) +
            (cacheCreationTokens ?? 0) + (outputTokens ?? 0);
          const update = measurement(used, models?.[selected ?? '']?.contextWindow ?? null, 'last_model_request',
            { inputTokens, cachedInputTokens, cacheCreationTokens, outputTokens, totalTokens, model: selected });
          usage = update.usage;
          ctx.onUsage?.(update);
        }
        if (event.is_error || String(event.subtype).startsWith('error')) {
          throw new Error(String(event.result || event.errors || 'Claude 运行失败'));
        }
        if (typeof event.result === 'string' && event.result && event.result !== replyText) {
          replyText = event.result;
          ctx.onLog(replyText);
        }
      }
      if (event.type !== 'assistant') return;
      const parsed = assistantMessage.safeParse(event.message);
      if (!parsed.success) return;
      const text: string[] = [];
      for (const block of parsed.data.content) {
        if (block.type === 'text' && block.text) {
          text.push(block.text);
          ctx.onLog(block.text);
        }
        if (block.type === 'tool_use' && block.name) {
          ctx.onStep(block.name);
          ctx.onLog('[' + block.name + ']\n');
          if (safe && block.name === 'ExitPlanMode') {
            const plan = block.input?.plan;
            const planSummary = typeof plan === 'string' && plan.trim() ? plan : text.join('\n') || replyText;
            if (planSummary) needsApproval = { title: '申请执行变更计划', planSummary, proposedActions: [] };
          }
        }
      }
      if (text.length) replyText = text.join('\n');
    };

    try {
      if (input.appendSystemPrompt || !ctx.ephemeralSession) {
        const path = await files.write('system.md', input.appendSystemPrompt);
        args.push('--append-system-prompt-file', input.wslDistro ? toWslPath(path) : path, '--system-prompt-snapshot', 'off');
      }
      if (ctx.mcp && !input.wslDistro) {
        // Claude expands the variable in headers. No credential is written to disk or argv.
        const server = { type: 'http', url: ctx.mcp.url, headers: { Authorization: 'Bearer ${Z_MCP_TOKEN}' } };
        const config = await files.write('mcp.json', JSON.stringify({ mcpServers: { z: server } }));
        if (ctx.permissionMode !== 'full_access') {
          args.push('--strict-mcp-config');
          allowedTools.push('mcp__z__post_feed_update', 'mcp__z__attach_evidence', 'mcp__z__request_human_approval');
        }
        args.push('--mcp-config', config);
      }
      if (allowedTools.length) args.push('--allowedTools', ...allowedTools);
      await runCli('claude', this.options, { ...input, args, onLine, onLog: text => ctx.onLog(files.redact(text)) });
      return { replyText: replyText || needsApproval?.planSummary || '', sessionRef, needsApproval, usage };
    } catch (error) {
      if (!confirmed && sessionRef) ctx.onSessionDiscarded?.(sessionRef);
      throw files.redactError(error);
    } finally {
      await files.close();
    }
  }
}

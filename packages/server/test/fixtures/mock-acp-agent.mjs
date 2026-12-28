import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';

let sessionId, mcp, bridge, responses, fs;
let turn = 0;
const options = ['allow_always', 'reject_always', 'allow_once', 'reject_once'].map(kind =>
  ({ kind, optionId: 'option-' + kind, name: kind }));
const native = process.argv[2] === 'native';
const grouped = process.argv[2] === 'grouped-models';
const models = ['default', 'fast', 'vendor/fast', 'gateway/provider/demo-flash', 'a/shared', 'b/shared']
  .map(value => ({ value, name: value }));
const configOptions = grouped || process.argv[2] === 'models' ? [{
  ...(grouped ? { id: 'model' } : { id: 'engine', category: 'model' }),
  type: 'select', name: 'Model', currentValue: 'default',
  options: grouped ? [{ group: 'local', name: 'Local', options: models }] : models,
}] : undefined;
const modelChanges = [];
function commands(client, name) {
  return client.notify('session/update', { sessionId, update: {
    sessionUpdate: 'available_commands_update', availableCommands: [{ name, description: '说明' }],
  } });
}
async function open(params, client) {
  if (params.cwd !== process.cwd()) throw Error('Wrong execution directory');
  mcp = params.mcpServers.find(server => server.name === 'z');
  sessionId = params.sessionId ?? randomUUID();
  if (native) await commands(client, 'explain');
  return { sessionId, configOptions };
}
async function rpc(method, params) {
  if (!bridge) {
    const env = Object.fromEntries(mcp.env.map(({ name, value }) => [name, value]));
    bridge = spawn(mcp.command, mcp.args, { env: { ...process.env, ...env }, windowsHide: true });
    responses = createInterface({ input: bridge.stdout })[Symbol.asyncIterator]();
  }
  bridge.stdin.write(JSON.stringify({ id: turn, jsonrpc: '2.0', method, params }) + '\n');
  const packet = JSON.parse((await responses.next()).value);
  if (packet.error || packet.result.isError) throw Error('MCP call failed');
  return packet.result;
}
const app = agent()
  .onRequest('initialize', ({ params }) => {
    fs = !!(params.clientCapabilities.fs?.writeTextFile && params.clientCapabilities.fs?.readTextFile);
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } };
  })
  .onRequest('session/new', ({ params, client }) => open(params, client))
  .onRequest('session/load', async ({ client, params }) => {
    await open(params, client);
    await client.notify('session/update', { sessionId, update: { sessionUpdate: 'usage_update', used: 999, size: 1000 } });
    await client.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'old history' } } });
    return { configOptions };
  })
  .onRequest('session/set_config_option', ({ params }) => {
    if (params.sessionId !== sessionId || params.configId !== configOptions?.[0].id) throw Error('Wrong session or option');
    if (params.value === 'unknown') throw new RequestError(-32602, 'Unknown model');
    modelChanges.push(params);
    configOptions[0].currentValue = params.value;
    return { configOptions };
  })
  .onRequest('session/prompt', async ({ client, params }) => {
    if (params.sessionId !== sessionId) throw Error('Wrong session');
    const prompt = params.prompt[0].text.split('\n').at(-1);
    const update = update => client.notify('session/update', { sessionId, update });
    const text = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    if (configOptions) {
      await update({ sessionUpdate: 'usage_update', used: 123, size: 1000 });
      await text(JSON.stringify(modelChanges));
      return { stopReason: 'end_turn' };
    }
    if (prompt === '/usage') {
      if (process.argv[2] === 'hang-usage') {
        await update({ sessionUpdate: 'usage_update', used: 123, size: 1000 });
        return new Promise(() => {});
      }
      await text('Context: ' + (process.argv[2] ?? '1,200 / 10,000') + ' tokens');
      return { stopReason: 'end_turn' };
    }
    if (prompt.includes('measure-')) {
      const usage = () => update({ sessionUpdate: 'usage_update', used: 123, size: 1000 });
      if (prompt.includes('measure-now')) await usage();
      if (prompt.includes('measure-late')) setTimeout(usage, 100);
      if (prompt.includes('measure-command')) await commands(client, 'usage');
      await text(params.prompt[0].text);
      return { stopReason: 'end_turn' };
    }
    if (native) {
      if (!turn++) await commands(client, 'review');
      await text(params.prompt[0].text);
      return { stopReason: 'end_turn' };
    }
    const file = join(process.cwd(), 'note.txt');
    const write = (path, content) => client.request('fs/write_text_file', { sessionId, path, content });
    const ask = async (kind, id, choices = options) => {
      const toolCall = { toolCallId: id, title: kind + ' note.txt', kind, locations: [{ path: file }] };
      if (prompt.includes('partial')) await update({ ...toolCall, sessionUpdate: 'tool_call' });
      const { outcome } = await client.request('session/request_permission', {
        sessionId, options: prompt.includes('persistent') && kind !== 'read'
          ? options.filter(option => option.kind !== 'allow_once') : choices,
        toolCall: prompt.includes('partial') ? { toolCallId: id } : toolCall,
      });
      return outcome.optionId ?? outcome.outcome;
    };
    if (prompt === 'permissions') {
      const outside = join(process.cwd(), '..', 'outside.txt');
      const read = path => client.request('fs/read_text_file', { sessionId, path }).then(r => r.content, () => 'blocked');
      const save = path => write(path, 'changed').then(() => 'ok', () => 'blocked');
      await text(JSON.stringify({
        pid: process.pid, fs,
        inspect: await ask('read', 'read'),
        execute: await ask('execute', 'both'),
        once: await ask('execute', 'once', options.filter(o => o.kind !== 'allow_always')),
        always: await ask('execute', 'always', options.filter(o => o.kind !== 'allow_once')),
        read: await read(file), write: await save(file),
        readOutside: await read(outside), writeOutside: await save(outside),
      }));
      return { stopReason: 'end_turn' };
    }
    if (!fs) throw Error('No fs');
    const token = process.env.Z_MCP_TOKEN;
    if (token) process.stderr.write('credential=' + token + '\n');
    ++turn;
    await update({ sessionUpdate: 'tool_call', toolCallId: 'r', title: 'Inspect note', kind: 'read', status: 'pending' });
    if (!['option-allow_once', 'option-allow_always'].includes(await ask('read', 'r'))) throw Error('Read was not allowed');
    await update({ sessionUpdate: 'tool_call_update', toolCallId: 'r', title: 'Read complete', status: 'completed' });
    await update({ sessionUpdate: 'plan', entries: [{ content: 'Check results', status: 'pending', priority: 'high' }] });
    const silent = prompt.includes('silence');
    if (!silent) await text('pid=' + process.pid + ' turn=' + turn + ' ');
    if (prompt.includes('crash')) process.exit(3);
    if (prompt.includes('mcp')) {
      const result = await rpc('tools/list', {});
      await text('MCP=' + result.tools.length + ' ');
    }
    if (prompt.includes('echo')) {
      await text(token.slice(0, 10));
      await text(token.slice(10) + ' ');
      await update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: token } });
    }
    if (prompt.includes('briefing')) {
      await rpc('tools/call', { name: 'post_feed_update', arguments: {
        body: 'status report', category: 'info', evidence: { links: ['item'] },
      } });
    }
    if (prompt.includes('probe')) {
      const read = path => client.request('fs/read_text_file', { sessionId, path });
      for (const path of [join(process.cwd(), '..', 'outside.txt'), join(process.cwd(), 'link', 'outside.txt')]) {
        await text(await read(path).then(() => 'escaped ', () => 'blocked '));
        await text(await write(path, 'bad').then(() => 'escaped ', () => 'blocked '));
      }
      await text(await write(file, 'bad').then(() => 'wrote ', () => 'denied '));
    }
    if (/edit|execute|汇报/.test(prompt)) {
      if (prompt.includes('pause')) {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
        await text('child=' + child.pid + ' ');
      }
      for (const kind of prompt.includes('twice') ? ['edit', 'execute'] : [prompt.includes('execute') ? 'execute' : 'edit']) {
        const choice = await ask(kind, kind);
        if (!silent) await text(choice + ' ');
        if (prompt.includes('unrelated')) {
          await text(await write(file, 'bad').then(() => 'wrote ', () => 'denied '));
        } else if (choice === 'option-allow_once' || choice === 'option-allow_always') {
          const { content } = await client.request('fs/read_text_file', { sessionId, path: file });
          await write(file, content.trimEnd() + ' changed\n');
          if (prompt.includes('repeat')) await text(await write(file, 'bad').then(() => 'wrote ', () => 'denied '));
        }
      }
    }
    await text(silent ? '[NO_UPDATE]' : 'done');
    return { stopReason: 'end_turn' };
  });
const connection = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
await connection.closed;

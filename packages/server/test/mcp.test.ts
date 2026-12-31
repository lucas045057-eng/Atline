import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/server.js';
import type { AdapterRunContext } from '../src/adapters/agentAdapter.js';

let server: Awaited<ReturnType<typeof createApp>>;
let dataDir: string;
let scope: NonNullable<AdapterRunContext['mcp']>;
let finish: () => void;
let agentId: string;
let replyText: string;

beforeEach(async () => {
  replyText = '计划已提交';
  dataDir = mkdtempSync(join(tmpdir(), 'z-mcp-data-'));
  const gate = new Promise<void>(resolve => { finish = resolve; });
  server = await createApp({ dbPath: ':memory:', dataDir, port: 0, adapters: { claude_code: {
    run: async ctx => {
      scope = ctx.mcp!;
      await Promise.race([gate, new Promise<void>(resolve => {
        ctx.signal.addEventListener('abort', () => resolve(), { once: true });
      })]);
      return { replyText };
    },
  } } });
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  agentId = server.services.agents.create({
    displayName: 'cli', adapterType: 'claude_code', workspacePath: process.cwd(), permissionMode: 'safe_approval',
  }).agent.id;
});
afterEach(async () => {
  finish();
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const rpc = (method: string, params = {}, id: number | undefined = 1) => ({ jsonrpc: '2.0', method, params, id });
function send(body: unknown, token = scope.token, headers: Record<string, string> = {}) {
  return fetch(scope.url, { method: 'POST', headers: { authorization: 'Bearer ' + token,
    accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
async function call(name: string, args: object) {
  const response = await send(rpc('tools/call', { name, arguments: args }));
  expect(response.status).toBe(200);
  const data = await response.json() as { result: { isError?: boolean; content: { text: string }[] } };
  return data.result;
}

it('advertises Atline while retaining the z MCP server identity', async () => {
  const { agents, feed } = server.services;
  feed.createHumanPost({ body: '@cli initialize' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const init = await server.app.inject({
    method: 'POST', url: '/mcp', headers: { authorization: 'Bearer ' + scope.token },
    payload: rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
  });
  expect(init.json()).toMatchObject({ result: { serverInfo: { name: 'z', title: 'Atline' } } });
});

it('scopes MCP to an active run, negotiates tools, attaches evidence and records one approval', async () => {
  const { agents, feed, orchestrator } = server.services;
  const created = vi.spyOn(server.services.sse, 'broadcast');
  await server.app.inject({ method: 'POST', url: '/api/agents/' + agentId + '/report' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  expect((await send(rpc('tools/list'), 'wrong')).status).toBe(401);
  await server.setLanEnabled(true);
  const remote = await server.app.inject({ url: '/mcp', method: 'POST', remoteAddress: '192.168.3.4',
    headers: { authorization: 'Bearer ' + scope.token }, payload: rpc('tools/list') });
  expect(remote.statusCode).toBe(403);
  expect((await send(rpc('tools/list'), scope.token, { origin: 'https://other.test' })).status).toBe(403);
  const init = await send(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }));
  expect(await init.json()).toMatchObject({ result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } });
  expect((await send({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
  expect(await (await send(rpc('tools/list'))).json()).toMatchObject({ result: { tools: [
    { name: 'post_feed_update' }, { name: 'attach_evidence' }, { name: 'attach_file' }, { name: 'request_human_approval' },
  ] } });
  const postResult = await call('post_feed_update', { body: '进度 @cli', evidence: { links: ['a'] } });
  const { postId } = JSON.parse(postResult.content[0]!.text);
  expect(feed.getPost(postId)).toMatchObject({ authorAgentId: agentId, source: 'mcp' });
  await call('attach_evidence', { postId, evidence: { links: ['b'], filesChanged: ['config.ts'] } });
  expect(feed.getPost(postId).evidence).toEqual({ links: ['a', 'b'], filesChanged: ['config.ts'] });
  expect(server.services.search.search('config.ts')[0]!.postId).toBe(postId);
  const unrelated = feed.createHumanPost({ body: 'private' });
  expect((await call('attach_evidence', { postId: unrelated.id, evidence: { logs: 'bad' } })).isError).toBe(true);
  const plan = { title: '权限', planSummary: '允许写入', postId };
  await call('request_human_approval', plan);
  await call('request_human_approval', plan);
  expect(server.db.prepare('SELECT agent_id,post_id,status FROM approval_requests').all())
    .toEqual([{ agent_id: agentId, post_id: postId, status: 'pending' }]);
  finish();
  await orchestrator.waitForIdle();
  expect(agents.get(agentId).runtimeStatus).toBe('awaiting_approval');
  expect(agents.runs(agentId)).toMatchObject([{ status: 'awaiting_approval', postId }]);
  expect(created.mock.calls.filter(([event]) => event.type === 'approval.created')).toHaveLength(1);
  expect((await send(rpc('tools/list'))).status).toBe(401);
});

it('keeps MCP replies inside the triggering thread and permits evidence on the scoped comment', async () => {
  const { feed, agents, orchestrator } = server.services;
  const post = feed.createHumanPost({ body: '@cli 处理' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const posted = await call('post_feed_update', { body: '部分完成' });
  const { commentId } = JSON.parse(posted.content[0]!.text);
  await call('attach_evidence', { commentId, evidence: { artifacts: ['result.txt'] } });
  await call('request_human_approval', { title: '执行', planSummary: '更新文件' });
  finish();
  await orchestrator.waitForIdle();
  expect(feed.list().items).toHaveLength(1);
  expect(feed.getPost(post.id).comments).toHaveLength(1);
  expect(feed.getPost(post.id).comments[0]).toMatchObject({
    id: commentId, body: '计划已提交', evidence: { artifacts: ['result.txt'] },
  });
  expect(agents.runs(agentId)).toHaveLength(1);
});

it('deduplicates repeated post_feed_update calls in a single reply run and merges evidence with final replyText', async () => {
  const { feed, agents, orchestrator, search } = server.services;
  const post = feed.createHumanPost({ body: '@cli 处理重复' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const first = JSON.parse((await call('post_feed_update', {
    body: '第一步进度', evidence: { links: ['a'] },
  })).content[0]!.text);
  const second = JSON.parse((await call('post_feed_update', {
    body: '第二步进度', evidence: { filesChanged: ['foo.ts'] },
  })).content[0]!.text);
  expect(second.commentId).toBe(first.commentId);
  await call('attach_evidence', { commentId: first.commentId, evidence: { artifacts: ['out.txt'] } });
  replyText = '最终结论';
  finish();
  await orchestrator.waitForIdle();
  const comments = feed.getPost(post.id).comments;
  expect(comments).toHaveLength(1);
  expect(comments[0]).toMatchObject({
    id: first.commentId,
    body: '最终结论',
    evidence: { links: ['a'], filesChanged: ['foo.ts'], artifacts: ['out.txt'] },
  });
  expect(search.search('最终结论')).toMatchObject([{ entityType: 'comment', entityId: first.commentId, postId: post.id }]);
  expect(search.search('out.txt')).toMatchObject([{ entityType: 'comment', entityId: first.commentId, postId: post.id }]);
  expect(agents.turns(agentId).at(-1)).toMatchObject({ role: 'assistant', content: '最终结论' });
});

it('keeps the MCP comment body when a reply run finishes with an empty replyText', async () => {
  const { feed, agents, orchestrator } = server.services;
  const post = feed.createHumanPost({ body: '@cli 仅工具输出' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const posted = JSON.parse((await call('post_feed_update', { body: '只通过 MCP 发布的结论' })).content[0]!.text);
  replyText = '';
  finish();
  await orchestrator.waitForIdle();
  expect(agents.runs(agentId)[0]!.status).toBe('succeeded');
  const comments = feed.getPost(post.id).comments;
  expect(comments).toHaveLength(1);
  expect(comments[0]).toMatchObject({ id: posted.commentId, body: '只通过 MCP 发布的结论' });
  expect(agents.turns(agentId).at(-1)).toMatchObject({ role: 'assistant', content: '只通过 MCP 发布的结论' });
});

it('keeps ordinary replies without post_feed_update as a single comment', async () => {
  const { feed, agents, orchestrator } = server.services;
  const post = feed.createHumanPost({ body: '@cli 普通回复' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  replyText = '直接回答';
  finish();
  await orchestrator.waitForIdle();
  expect(feed.getPost(post.id).comments).toHaveLength(1);
  expect(feed.getPost(post.id).comments[0]).toMatchObject({ body: '直接回答' });
});

it('deduplicates repeated progress_report MCP updates into one post with no extra comment', async () => {
  const { feed, agents, orchestrator } = server.services;
  await server.app.inject({ method: 'POST', url: '/api/agents/' + agentId + '/report' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const p1 = JSON.parse((await call('post_feed_update', {
    body: '初版汇报', evidence: { links: ['l1'] },
  })).content[0]!.text);
  const p2 = JSON.parse((await call('post_feed_update', {
    body: '更新汇报', evidence: { links: ['l2'] },
  })).content[0]!.text);
  expect(p2.postId).toBe(p1.postId);
  replyText = '汇报结束';
  finish();
  await orchestrator.waitForIdle();
  expect(feed.list().items).toHaveLength(1);
  expect(feed.getPost(p1.postId)).toMatchObject({ body: '更新汇报', evidence: { links: ['l1', 'l2'] }, comments: [] });
});

it('stages tool updates and approvals for a DM without replacing the final answer or creating a post', async () => {
  const { agents, approvals, feed, orchestrator } = server.services;
  const response = await server.app.inject({
    method: 'POST', url: '/api/agents/' + agentId + '/messages', payload: { body: '请检查' },
  });
  expect(response.statusCode).toBe(201);
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const update = await call('post_feed_update', { body: '检查中' });
  const { postId } = JSON.parse(update.content[0]!.text);
  await call('attach_evidence', { postId, evidence: { filesChanged: ['note.txt'] } });
  const plan = await call('request_human_approval', { postId, title: '确认', planSummary: '修改文件' });
  const { approvalId } = JSON.parse(plan.content[0]!.text);
  expect(feed.list().items).toHaveLength(0);
  finish();
  await orchestrator.waitForIdle();
  expect(agents.turns(agentId).at(-1)).toMatchObject({
    role: 'assistant', content: '计划已提交', meta: { evidence: { filesChanged: ['note.txt'] } },
  });
  expect(approvals.forRun(response.json().run.id)).toMatchObject({ id: approvalId, postId: null, status: 'pending' });
  expect(feed.list().items).toHaveLength(0);
});

it('expires a stopped run’s outstanding approval before the workspace can change', async () => {
  const { feed, agents } = server.services;
  const [run] = feed.createHumanPost({ body: '@cli plan' }).activeRuns;
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const plan = await call('request_human_approval', { title: 'review', planSummary: 'change a file' });
  const { approvalId } = JSON.parse(plan.content[0]!.text);
  await server.app.inject({ method: 'POST', url: '/api/runs/' + run!.id + '/stop' });
  expect(agents.get(agentId).runtimeStatus).toBe('idle');
  agents.update(agentId, { workspacePath: join(process.cwd(), 'src') });
  const decision = await server.app.inject({ method: 'POST', url: '/api/approvals/' + approvalId + '/approve' });
  expect(decision.statusCode).toBe(409);
  expect(agents.runs(agentId)).toMatchObject([{ status: 'cancelled' }]);
});

it.each([true, false])('publishes scheduled MCP content only after the silence decision (silent=%s)', async silent => {
  const { feed, orchestrator, agents } = server.services;
  replyText = silent ? '[NO_UPDATE]' : '定时简报';
  orchestrator.enqueueRun({ agentId, triggerType: 'cron', promptText: '检查更新' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const result = await call('post_feed_update', { body: '定时简报', category: 'info' });
  const { postId } = JSON.parse(result.content[0]!.text);
  await call('attach_evidence', { postId, evidence: { links: ['source'] } });
  expect(feed.list().items).toHaveLength(0);
  finish();
  await orchestrator.waitForIdle();
  if (silent) {
    expect(agents.runs(agentId)[0]!.status).toBe('skipped_no_update');
    expect(feed.list().items).toHaveLength(0);
  } else {
    expect(feed.list().items).toMatchObject([{
      id: postId, source: 'cron', body: '定时简报', category: 'info', evidence: { links: ['source'] },
    }]);
  }
});

it('reserves one approval for a catch-up and links it to the final briefing', async () => {
  const { feed, orchestrator, agents } = server.services;
  orchestrator.enqueueRun({ agentId, triggerType: 'cron_catch_up', promptText: '检查更新' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const result = await call('request_human_approval', { title: '定时任务', planSummary: '更新文件' });
  const { postId, approvalId } = JSON.parse(result.content[0]!.text);
  finish();
  await orchestrator.waitForIdle();
  expect(feed.getPost(postId)).toMatchObject({
    source: 'cron', approvalRequests: [{ id: approvalId, status: 'pending', planSummary: '更新文件' }],
  });
  expect(agents.runs(agentId)[0]!.status).toBe('awaiting_approval');
});

it('bridges newline-delimited stdio including notifications without leaking the token', async () => {
  const { agents, feed } = server.services;
  feed.createHumanPost({ body: '@cli bridge' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const bridge = spawn(process.execPath, ['--import', 'tsx', join(process.cwd(), 'src/mcp/stdioServer.ts')], {
    env: { ...process.env, Z_MCP_URL: scope.url, Z_MCP_TOKEN: scope.token },
    windowsHide: true,
  });
  let output = '';
  bridge.stdout.on('data', chunk => { output += chunk; });
  const closed = once(bridge, 'close');
  bridge.stdin.end([
    rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
    { jsonrpc: '2.0', method: 'notifications/initialized' }, rpc('tools/list', {}, 2),
  ].map(message => JSON.stringify(message)).join('\n') + '\n');
  expect((await closed)[0]).toBe(0);
  expect(output).not.toContain(scope.token);
  expect(output.trim().split(/\r?\n/).map(line => JSON.parse(line))).toMatchObject([
    { id: 1, result: { serverInfo: { name: 'z' } } }, { id: 2, result: { tools: expect.any(Array) } },
  ]);
});

it('attaches workspace video and HTML files to a single converged feed reply comment', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'z-mcp-reply-'));
  try {
    const mp4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypisom1234', 'latin1')]);
    writeFileSync(join(workspace, 'clip.mp4'), mp4);
    writeFileSync(join(workspace, 'preview.html'), '<!doctype html><h1>Motion</h1>');
    server.services.agents.update(agentId, { workspacePath: workspace });

    const { feed, agents, orchestrator } = server.services;
    const post = feed.createHumanPost({ body: '@cli 生成视频和预览' });
    await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));

    const firstAttach = await call('attach_file', { path: 'clip.mp4', name: '样片.mp4' });
    expect(firstAttach.isError).toBeUndefined();
    expect(JSON.parse(firstAttach.content[0]!.text)).toMatchObject({
      name: '样片.mp4', mimeType: 'video/mp4', pendingPublication: true,
    });

    const posted = JSON.parse((await call('post_feed_update', { body: '样片已生成' })).content[0]!.text);
    const secondAttach = await call('attach_file', { path: 'preview.html' });
    expect(secondAttach.isError).toBeUndefined();
    expect(JSON.parse(secondAttach.content[0]!.text)).toMatchObject({
      name: 'preview.html', mimeType: 'text/html', commentId: posted.commentId,
    });

    replyText = '成片和动效预览已附在下方';
    finish();
    await orchestrator.waitForIdle();

    const comments = feed.getPost(post.id).comments;
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ id: posted.commentId, body: '成片和动效预览已附在下方' });
    expect(comments[0]!.attachments.map(item => ({ name: item.originalName, mime: item.mimeType }))).toEqual([
      { name: '样片.mp4', mime: 'video/mp4' },
      { name: 'preview.html', mime: 'text/html' },
    ]);
    const videoFetch = await server.app.inject(comments[0]!.attachments[0]!.url);
    expect(videoFetch.headers['content-disposition']).toMatch(/^inline/);
    const htmlFetch = await server.app.inject(comments[0]!.attachments[1]!.url);
    expect(htmlFetch.headers['content-disposition']).toMatch(/^attachment/);
    expect(htmlFetch.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

it('attaches workspace files to DM turns without creating feed posts', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'z-mcp-dm-'));
  try {
    writeFileSync(join(workspace, 'card.html'), '<div>DM Preview</div>');
    server.services.agents.update(agentId, { workspacePath: workspace });

    const { agents, feed, orchestrator } = server.services;
    const response = await server.app.inject({
      method: 'POST', url: '/api/agents/' + agentId + '/messages', payload: { body: '发我一个预览页' },
    });
    expect(response.statusCode).toBe(201);
    await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));

    const attached = await call('attach_file', { path: 'card.html' });
    expect(attached.isError).toBeUndefined();
    replyText = '已附带预览页';
    finish();
    await orchestrator.waitForIdle();

    expect(feed.list().items).toHaveLength(0);
    const turn = agents.turns(agentId).at(-1)!;
    expect(turn).toMatchObject({ role: 'assistant', content: '已附带预览页' });
    expect(turn.attachments).toMatchObject([{ originalName: 'card.html', mimeType: 'text/html', ownerType: 'turn' }]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

it.each([false, true])('handles cron attach_file on publish and cleans up orphans on [NO_UPDATE] (silent=%s)', async silent => {
  const workspace = mkdtempSync(join(tmpdir(), 'z-mcp-cron-'));
  try {
    const mp4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypisomcron', 'latin1')]);
    writeFileSync(join(workspace, 'daily.mp4'), mp4);
    server.services.agents.update(agentId, { workspacePath: workspace });

    const { agents, feed, orchestrator } = server.services;
    replyText = silent ? '[NO_UPDATE]' : '今日视频简报';
    orchestrator.enqueueRun({ agentId, triggerType: 'cron', promptText: '生成每日简报' });
    await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));

    const attached = await call('attach_file', { path: 'daily.mp4' });
    expect(attached.isError).toBeUndefined();
    const { attachmentId } = JSON.parse(attached.content[0]!.text) as { attachmentId: string };
    const storedRow = server.db.prepare('SELECT stored_rel_path FROM attachments WHERE id=?').get(attachmentId) as { stored_rel_path: string };
    expect(storedRow).toBeTruthy();

    finish();
    await orchestrator.waitForIdle();

    if (silent) {
      expect(agents.runs(agentId)[0]!.status).toBe('skipped_no_update');
      expect(feed.list().items).toHaveLength(0);
      expect(server.db.prepare('SELECT id FROM attachments WHERE id=?').get(attachmentId)).toBeUndefined();
      expect(existsSync(join(dataDir, 'uploads', storedRow.stored_rel_path))).toBe(false);
    } else {
      const posts = feed.list().items;
      expect(posts).toHaveLength(1);
      expect(posts[0]!.attachments).toMatchObject([{ id: attachmentId, originalName: 'daily.mp4', mimeType: 'video/mp4', ownerType: 'post' }]);
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

it('rejects attach_file for paths outside the workspace or via escaping symlinks', async () => {
  const base = mkdtempSync(join(tmpdir(), 'z-mcp-sec-'));
  const workspace = join(base, 'work');
  const outside = join(base, 'outside');
  try {
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const secret = join(outside, 'secret.html');
    writeFileSync(secret, '<p>nope</p>');
    symlinkSync(outside, join(workspace, 'link'), 'junction');
    server.services.agents.update(agentId, { workspacePath: workspace });

    const { agents, feed, orchestrator } = server.services;
    feed.createHumanPost({ body: '@cli 检查越权' });
    await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));

    for (const badPath of ['../outside/secret.html', secret, 'link/secret.html']) {
      const result = await call('attach_file', { path: badPath });
      expect(result.isError).toBe(true);
    }
    expect(server.db.prepare('SELECT id FROM attachments').all()).toEqual([]);

    finish();
    await orchestrator.waitForIdle();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

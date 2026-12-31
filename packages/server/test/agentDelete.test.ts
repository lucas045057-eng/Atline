import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AttachmentSchema, type CreateAgentInput } from '@z/shared';
import type { AgentAdapter } from '../src/adapters/agentAdapter.js';
import { createApp } from '../src/server.js';
import { recordBackground } from '../src/services/backgroundUpdates.js';
import { insertQueuedRun, recordTurn, withWorkspaceChange } from '../src/services/runQueue.js';

let server: Awaited<ReturnType<typeof createApp>>;
let dir: string;
let adapter: AgentAdapter;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'z-agent-delete-'));
  adapter = { run: async () => ({ replyText: 'ok' }), disposeAgent: vi.fn(async () => {}) };
  server = await createApp({ dbPath: ':memory:', dataDir: dir, deferStart: true, enableCron: true,
    adapters: { acp: adapter, codex_cli: adapter } });
});

afterEach(async () => {
  await server.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const url = (id: string) => '/api/agents/' + id;
const create = (changes: Partial<CreateAgentInput> = {}) => server.services.agents.create({
  displayName: 'Editor', adapterType: 'codex_cli', workspacePath: dir, ...changes,
}).agent;
const batch = (payload: object) => server.app.inject({ method: 'POST', url: '/api/agents/batch', payload });
const preview = async (id: string) => {
  const response = await server.app.inject(url(id) + '/delete-preview');
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};

async function upload(avatar = false) {
  const result = await server.app.inject({
    method: 'POST', url: '/api/uploads' + (avatar ? '?purpose=avatar' : ''),
    headers: { 'content-type': 'multipart/form-data; boundary=file' },
    payload: '--file\r\nContent-Disposition: form-data; name="file"; filename="a.gif"\r\n' +
      'Content-Type: image/gif\r\n\r\nGIF89a\r\n--file--\r\n',
  });
  expect(result.statusCode, result.body).toBe(201);
  const file = AttachmentSchema.parse(result.json());
  const path = join(dir, 'uploads', file.storedRelPath);
  expect(existsSync(path)).toBe(true);
  return { ...file, path };
}

it('accepts empty DELETE requests with or without JSON headers, but rejects invalid bodies', async () => {
  const { app } = server;
  for (const headers of [{}, { 'content-type': 'application/json' },
    { 'content-type': 'application/json', 'transfer-encoding': 'chunked' }]) {
    const { id } = create();
    const request = { method: 'DELETE', url: url(id) } as const;
    for (const payload of ['null', '{', '{"force":true}']) {
      expect((await app.inject({ ...request, headers: { 'content-type': 'application/json' }, payload })).statusCode).toBe(400);
    }
    const response = await app.inject({ ...request, headers });
    expect(response.json()).toEqual({ ok: true, id, deletedPostIds: [] });
    expect((await app.inject(request)).statusCode).toBe(404);
    expect((await app.inject(url(id) + '/delete-preview')).statusCode).toBe(404);
  }
});

it('counts only the target agent and reports pending approvals, workspace changes and rollovers as busy', async () => {
  const { db, services: { approvals, feed, lists, skills, orchestrator } } = server;
  const skill = skills.create({ name: 'Audit', content: 'check' });
  const agent = create({ skillIds: [skill.id] });
  const { id } = agent;
  const other = create();
  const post = feed.createAgentPost(id, { body: 'first' });
  feed.createAgentPost(id, { body: 'second' });
  feed.createAgentPost(other.id, { body: 'unrelated' });
  feed.createAgentComment(id, post.id, { body: 'comment' });
  lists.create({ name: 'Alpha', agentIds: [id, other.id] });
  lists.create({ name: 'Beta', agentIds: [id] });
  recordTurn(db, agent, 'user', 'one', null);
  expect((await preview(id)).isBusy).toBe(false);
  await withWorkspaceChange(db, id, async () => {
    expect((await preview(id)).isBusy).toBe(true);
    expect((await server.app.inject({ method: 'DELETE', url: url(id) })).statusCode).toBe(409);
  });
  let finish!: () => void;
  const summary = new Promise<void>(resolve => { finish = resolve; });
  adapter.runIsolated = async () => { await summary; return { replyText: '{}' }; };
  const pending = orchestrator.previewRollover(id);
  try {
    expect((await preview(id)).isBusy).toBe(true);
    expect((await server.app.inject({ method: 'DELETE', url: url(id) })).statusCode).toBe(409);
    expect(adapter.disposeAgent).not.toHaveBeenCalled();
  } finally {
    finish();
    await pending;
  }
  const run = insertQueuedRun(db, { agentId: id, triggerType: 'cron', promptText: 'go' });
  expect((await preview(id)).isBusy).toBe(true);
  db.prepare("UPDATE agent_runs SET status='awaiting_approval' WHERE id=?").run(run.id);
  approvals.create(run, post.id, null, { title: 'Plan', planSummary: 'ok', proposedActions: [] });
  expect(await preview(id)).toEqual({
    agentId: id, displayName: 'Editor', isBusy: true,
    counts: { posts: 2, comments: 1, turns: 1, runs: 1, pendingApprovals: 1, lists: 2, skills: 1 },
    worktree: { enabled: false, exists: false, dirtyFilesCount: 0, aheadCount: 0, merged: true, unsafe: false },
  });
});

it('applies batch actions once per distinct id and rolls back every action on an unknown id', async () => {
  const { agents, lists, sse, cron } = server.services;
  const first = create(), second = create();
  const listId = lists.create({ name: 'Team', agentIds: [second.id] }).id;
  const ids = [first.id, second.id, first.id];
  const broadcast = vi.spyOn(sse, 'broadcast');
  const rebuild = vi.spyOn(cron, 'rebuild');
  const submit = async (action: object, agentIds = ids) => {
    const result = await batch({ ...action, agentIds });
    expect(result.json()).toEqual({ ok: true });
  };
  await submit({ action: 'pin', isPinned: true });
  expect(agents.list().map(a => a.isPinned)).toEqual([true, true]);
  expect(broadcast.mock.calls.map(([e]) => e.type)).toEqual(['agent.updated', 'agent.updated']);
  expect(rebuild).not.toHaveBeenCalled();
  await submit({ action: 'lifecycle', status: 'archived' });
  expect(agents.list().map(a => a.lifecycleStatus)).toEqual(['archived', 'archived']);
  expect(rebuild).toHaveBeenCalledTimes(2);
  broadcast.mockClear();
  await submit({ action: 'addToList', listId });
  expect(lists.list()[0]!.agentIds).toEqual([second.id, first.id]);
  await submit({ action: 'removeFromList', listId }, [first.id, first.id]);
  expect(lists.list()[0]!.agentIds).toEqual([second.id]);
  expect(broadcast.mock.calls.map(([e]) => e.type)).toEqual(['lists.updated', 'lists.updated']);
  broadcast.mockClear();
  const before = { agents: agents.list(), lists: lists.list() };
  for (const action of [{ action: 'lifecycle', status: 'active' }, { action: 'pin', isPinned: false },
    { action: 'addToList', listId }, { action: 'removeFromList', listId }]) {
    const result = await batch({ ...action, agentIds: [first.id, second.id, 'missing'] });
    expect([400, 404]).toContain(result.statusCode);
    expect({ agents: agents.list(), lists: lists.list() }).toEqual(before);
  }
  expect((await batch({ action: 'addToList', agentIds: ids, listId: 'missing' })).statusCode).toBe(404);
  expect((await batch({ action: 'pin', isPinned: false, agentIds: [] })).statusCode).toBe(400);
  expect(broadcast).not.toHaveBeenCalled();
});

it('deletes private history and unshared uploads, preserving public text and clearing approval-only attention', async () => {
  const { app, db, services: { agents, approvals, bookmarks, feed, lists, notifications, skills, sse } } = server;
  const avatar = await upload(true), file = await upload();
  const skill = skills.create({ name: 'Test', content: 'check' });
  const agent = create({ handle: 'original', sessionRef: 'session', avatar: avatar.url, skillIds: [skill.id],
    autonomous: { enabled: true, allowWeb: false } });
  const { id } = agent;
  agents.update(id, { handle: 'renamed' });
  lists.create({ name: 'Project', agentIds: [id] });
  const post = feed.createAgentPost(id, { body: 'retain post' });
  const comment = feed.createAgentComment(id, post.id, { body: 'retain comment' });
  feed.clearAllAttention();
  const run = insertQueuedRun(db, { agentId: id, triggerType: 'cron', promptText: 'job', postId: post.id });
  const failed = insertQueuedRun(db, { agentId: id, triggerType: 'cron', promptText: 'fail' });
  db.prepare("UPDATE agent_runs SET status='failed' WHERE id=?").run(failed.id);
  notifications.readRun(failed.id);
  const turn = recordTurn(db, agent, 'user', 'private', run.id, { attachmentIds: [file.id] });
  bookmarks.create({ targetType: 'turn', targetId: turn.id });
  const plan = { title: 'Plan', planSummary: 'check', proposedActions: [] };
  approvals.create(run, post.id, null, plan);
  const seen = approvals.create(failed, null, null, plan);
  notifications.seen(['approval:' + seen.id]);
  db.prepare('UPDATE posts SET needs_attention=1 WHERE id=?').run(post.id);
  db.prepare('INSERT INTO unread_chat_replies(agent_id,run_id) VALUES (?,?)').run(id, run.id);
  db.prepare(`INSERT INTO cron_dispatches(id,agent_id,scheduled_slot,run_id,created_at)
    VALUES ('slot',?,?,?,?)`).run(id, run.createdAt, run.id, run.createdAt);
  db.prepare(`INSERT INTO autonomous_runs(id,agent_id,trigger,local_day,status,started_at)
    VALUES ('auto',?,'manual','2026-12-01','published',?)`).run(id, run.createdAt);
  db.prepare(`INSERT INTO autonomous_memory(id,agent_id,run_id,kind,topic,summary,created_at)
    VALUES ('memory',?,'auto','thought','topic','summary',?)`).run(id, run.createdAt);
  recordBackground(db, 'cron', id, run.id, post.id, 'summary');
  const tables = ['agents', 'agent_runs', 'conversation_turns', 'approval_requests', 'seen_approvals', 'cron_dispatches',
    'agent_list_members', 'agent_skills', 'agent_autonomous_configs', 'autonomous_runs', 'autonomous_memory',
    'agent_handle_aliases', 'background_updates', 'unread_chat_replies', 'notification_dismissals', 'bookmarks', 'attachments'];
  for (const table of tables) expect(db.prepare('SELECT 1 FROM ' + table).get(), table).toBeDefined();
  const broadcast = vi.spyOn(sse, 'broadcast');
  const result = await app.inject({ method: 'DELETE', url: url(id), payload: '',
    headers: { 'content-type': 'application/json; charset=utf-8' } });
  expect(result.json()).toEqual({ ok: true, id, deletedPostIds: [] });
  for (const table of tables) expect(db.prepare('SELECT 1 FROM ' + table).get(), table).toBeUndefined();
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT * FROM posts').get()).toMatchObject({
    body: 'retain post', author_type: 'agent', author_agent_id: null, needs_attention: 0,
  });
  expect(db.prepare('SELECT * FROM comments').get()).toMatchObject({
    id: comment.id, body: 'retain comment', author_type: 'agent', author_agent_id: null,
  });
  expect(db.prepare('SELECT body,agent_name FROM search_index ORDER BY body').all()).toEqual([
    { body: 'retain comment', agent_name: '' }, { body: 'retain post', agent_name: '' },
  ]);
  expect(notifications.list('all').items.map(item => item.agent)).toEqual([null, null]);
  expect(existsSync(avatar.path)).toBe(false);
  expect(existsSync(file.path)).toBe(false);
  expect(broadcast.mock.calls.slice(-5).map(([event]) => event)).toEqual([
    { type: 'agent.deleted', data: { id } },
    { type: 'lists.updated', data: [expect.objectContaining({ agentIds: [] })] },
    { type: 'skills.updated', data: skills.list() },
    { type: 'notifications.updated', data: { pendingApprovalCount: 0, unreadCount: 0 } },
    { type: 'attention.count', data: { count: 0 } },
  ]);
  expect(create({ handle: 'original', sessionRef: 'session' })).toMatchObject({ handle: 'original', sessionRef: 'session' });
  expect(create({ handle: 'renamed' }).handle).toBe('renamed');
});

it.each(['agent', 'human'])('preserves an avatar shared with another %s profile', async owner => {
  const avatar = await upload(true);
  const { id } = create({ avatar: avatar.url });
  if (owner === 'agent') create({ avatar: avatar.url });
  else server.services.settings.updateProfile({ avatar: avatar.url });
  expect((await server.app.inject({ method: 'DELETE', url: url(id) })).statusCode).toBe(200);
  expect(existsSync(avatar.path)).toBe(true);
  expect((await server.app.inject(avatar.url)).statusCode).toBe(200);
});

it('deletes complete authored threads and their uploads but retains comments and unread activity elsewhere', async () => {
  const { app, db, services: { approvals, bookmarks, feed, sse } } = server;
  const { id } = create();
  const postFile = await upload(), commentFile = await upload(), keptFile = await upload();
  const post = feed.createAgentPost(id, { body: 'remove #topic', attachmentIds: [postFile.id] });
  const comment = feed.createHumanComment(post.id, { body: 'reply #topic', attachmentIds: [commentFile.id] });
  const other = feed.createHumanPost({ body: 'other' });
  const kept = feed.createAgentComment(id, other.id, { body: 'keep', attachmentIds: [keptFile.id] });
  const run = insertQueuedRun(db, { agentId: id, triggerType: 'comment', postId: other.id, promptText: 'go' });
  approvals.create(run, other.id, null, { title: 'Plan', planSummary: 'ok', proposedActions: [] });
  bookmarks.create({ targetType: 'post', targetId: post.id });
  bookmarks.create({ targetType: 'comment', targetId: comment.id });
  bookmarks.create({ targetType: 'comment', targetId: kept.id });
  const broadcast = vi.spyOn(sse, 'broadcast');
  const result = await app.inject({ method: 'DELETE', url: url(id), payload: { deletePosts: true } });
  expect(result.json()).toEqual({ ok: true, id, deletedPostIds: [post.id] });
  expect(broadcast).toHaveBeenCalledWith({ type: 'agent.deleted', data: { id, deletedPostIds: [post.id] } });
  expect(db.prepare('SELECT id,needs_attention FROM posts').all()).toEqual([{ id: other.id, needs_attention: 1 }]);
  expect(db.prepare('SELECT id,body,author_agent_id FROM comments').all()).toEqual([
    { id: kept.id, body: 'keep', author_agent_id: null },
  ]);
  expect(db.prepare('SELECT target_id FROM bookmarks').all()).toEqual([{ target_id: kept.id }]);
  expect(db.prepare('SELECT id FROM attachments').all()).toEqual([{ id: keptFile.id }]);
  for (const table of ['post_tags', 'unread_activity', 'search_index']) {
    expect(db.prepare('SELECT * FROM ' + table + ' WHERE post_id=?').all(post.id)).toEqual([]);
  }
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect([postFile, commentFile, keptFile].map(file => existsSync(file.path))).toEqual([false, false, true]);
});

it('rolls back dependent rows and skips unlinks and deletion events if the final delete fails', async () => {
  const { app, db, services: { feed, bookmarks, sse } } = server;
  const { id } = create();
  const file = await upload();
  const post = feed.createAgentPost(id, { body: 'keep', attachmentIds: [file.id] });
  bookmarks.create({ targetType: 'post', targetId: post.id });
  db.exec("CREATE TRIGGER blocked BEFORE DELETE ON agents BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  const broadcast = vi.spyOn(sse, 'broadcast');
  const result = await app.inject({ method: 'DELETE', url: url(id), payload: { deletePosts: true } });
  expect(result.statusCode).toBe(500);
  expect(feed.getPost(post.id)).toMatchObject({ isBookmarked: true, attachments: [{ id: file.id }] });
  expect(existsSync(file.path)).toBe(true);
  expect(broadcast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'agent.deleted' }));
});

function blockedRun() {
  let started!: (signal: AbortSignal) => void;
  const ready = new Promise<AbortSignal>(resolve => { started = resolve; });
  const run = async ({ signal }: { signal: AbortSignal }) => {
    started(signal);
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return { replyText: 'late' };
  };
  return { run, ready };
}

it('pins a live ACP agent without restarting it, then drains the run and stops future cron ticks on delete', async () => {
  const { app, db, services: { agents, cron, nativeSkills, orchestrator } } = server;
  const blocked = blockedRun();
  adapter.run = blocked.run;
  const created = await app.inject({ method: 'POST', url: '/api/agents', payload: {
    displayName: 'Live', adapterType: 'acp', adapterConfig: { command: 'buddy' }, workspacePath: dir,
    isPinned: true, sessionRef: 'bound', cronEnabled: true, cronExpr: '* * * * *', cronCatchUpEnabled: false,
  } });
  expect(created.statusCode, created.body).toBe(201);
  const { id, isPinned } = created.json().agent;
  expect(isPinned).toBe(true);
  const patch = async (payload: object) => app.inject({ method: 'PATCH', url: url(id), payload });
  expect((await patch({ isPinned: false, category: 'work' })).json()).toMatchObject({ isPinned: false, category: 'work' });
  expect((await patch({ isPinned: true, bio: 'working' })).json()).toMatchObject({ isPinned: true, bio: 'working' });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  server.startRuntime();
  orchestrator.enqueueRun({ agentId: id, triggerType: 'progress_report', promptText: 'run' });
  const signal = await blocked.ready;
  const context = JSON.stringify({ source: 'unknown', measuredAt: new Date().toISOString(), segmentIndex: 1 });
  db.prepare("UPDATE agents SET context_usage_json=?,prompt_state_json='{}' WHERE id=?").run(context, id);
  const rebuild = vi.spyOn(cron, 'rebuild');
  const clear = vi.spyOn(nativeSkills, 'clear');
  expect((await patch({ isPinned: false })).json()).toMatchObject({ isPinned: false, sessionRef: 'bound', runtimeStatus: 'running' });
  expect((await batch({ action: 'pin', isPinned: true, agentIds: [id] })).statusCode).toBe(200);
  expect(agents.get(id)).toMatchObject({ isPinned: true, sessionRef: 'bound', runtimeStatus: 'running' });
  expect(db.prepare('SELECT context_usage_json,prompt_state_json FROM agents WHERE id=?').get(id))
    .toEqual({ context_usage_json: context, prompt_state_json: '{}' });
  expect(adapter.disposeAgent).not.toHaveBeenCalled();
  expect(rebuild).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
  expect(signal.aborted).toBe(false);
  expect((await preview(id)).isBusy).toBe(true);
  const errors = vi.spyOn(console, 'error');
  expect((await app.inject({ method: 'DELETE', url: url(id) })).statusCode).toBe(200);
  expect(signal.aborted).toBe(true);
  expect(adapter.disposeAgent).toHaveBeenCalledWith(id);
  expect(clear).toHaveBeenCalledWith(id);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(errors).not.toHaveBeenCalled();
  expect(db.prepare('SELECT * FROM agent_runs').all()).toEqual([]);
  expect(db.prepare('SELECT * FROM cron_dispatches').all()).toEqual([]);
});

it('waits for an autonomous run to abort before deleting its state', async () => {
  const blocked = blockedRun();
  adapter.runIsolated = blocked.run;
  const { id } = create({ autonomous: { enabled: true, allowWeb: false } });
  await server.services.autonomous.triggerManual(id);
  const signal = await blocked.ready;
  expect((await preview(id)).isBusy).toBe(true);
  expect((await server.app.inject({ method: 'DELETE', url: url(id) })).statusCode).toBe(200);
  expect(signal.aborted).toBe(true);
  expect(server.db.prepare('SELECT 1 FROM autonomous_runs').all()).toEqual([]);
  expect(server.db.prepare('SELECT 1 FROM posts').all()).toEqual([]);
});

it('protects dirty and unmerged work before shutdown and retains the branch after forced removal', async () => {
  const { app, services: { agents, cron, worktrees } } = server;
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'commit.gpgSign=false',
    '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', ...args], { cwd, windowsHide: true, stdio: 'pipe' });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '--allow-empty', '-qm', 'baseline');
  const { agent } = await worktrees.create({ displayName: 'Code', adapterType: 'codex_cli', workspacePath: repo,
    worktreeEnabled: true });
  const { id, worktreePath, worktreeBranch } = agent;
  const file = join(worktreePath!, 'change.txt');
  writeFileSync(file, 'unsaved');
  const request = { method: 'DELETE', url: url(id) } as const;
  const removeJob = vi.spyOn(cron, 'remove');
  for (const committed of [false, true]) {
    if (committed) {
      git(worktreePath!, 'add', '.');
      git(worktreePath!, 'commit', '-qm', 'unmerged');
    }
    expect((await preview(id)).worktree).toMatchObject({
      enabled: true, exists: true, unsafe: true, dirtyFilesCount: committed ? 0 : 1, aheadCount: committed ? 1 : 0,
      merged: !committed,
    });
    const result = await app.inject(request);
    expect(result.statusCode).toBe(409);
    expect(result.json().code).toBe('WORKTREE_UNSAFE');
    expect(readFileSync(file, 'utf8')).toBe('unsaved');
    expect(agents.get(id)).toEqual(agent);
    expect(adapter.disposeAgent).not.toHaveBeenCalled();
    expect(removeJob).not.toHaveBeenCalled();
  }
  const result = await app.inject({ ...request, payload: { forceWorktree: true } });
  expect(result.statusCode, result.body).toBe(200);
  expect(existsSync(worktreePath!)).toBe(false);
  expect(agents.list()).toEqual([]);
  git(repo, 'show-ref', '--verify', 'refs/heads/' + worktreeBranch);
}, 20_000);

it('retains uploaded content owned by a surviving post even if used as an avatar', async () => {
  const file = await upload();
  const post = server.services.feed.createHumanPost({ body: 'shared', attachmentIds: [file.id] });
  const { id } = create({ avatar: file.url });
  expect((await server.app.inject({ method: 'DELETE', url: url(id) })).statusCode).toBe(200);
  expect(server.services.feed.getPost(post.id).attachments.map(a => a.id)).toEqual([file.id]);
  expect(existsSync(file.path)).toBe(true);
});

it('settles other agents’ approvals on removed threads without redirecting queued follow-ups to chat', async () => {
  const { app, db, services: { agents, approvals, chat, feed } } = server;
  const author = create(), other = create();
  const post = feed.createAgentPost(author.id, { body: 'thread' });
  const run = insertQueuedRun(db, { agentId: other.id, postId: post.id, triggerType: 'comment', promptText: 'check' });
  db.prepare("UPDATE agent_runs SET status='running' WHERE id=?").run(run.id);
  const controller = new AbortController();
  const decision = approvals.createLiveApproval(run, post.id, null, {
    title: 'Plan', planSummary: 'check', proposedActions: [],
  }, controller.signal);
  const followup = insertQueuedRun(db, { agentId: other.id, postId: post.id, triggerType: 'approval_followup',
    promptText: 'write', permissionOverride: 'trust_workspace' });
  const unrelated = insertQueuedRun(db, { agentId: other.id, triggerType: 'cron', promptText: 'ok' });
  const request = { method: 'DELETE', url: url(author.id), payload: { deletePosts: true } } as const;
  db.exec("CREATE TRIGGER blocked BEFORE DELETE ON agents BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  expect((await app.inject(request)).statusCode).toBe(500);
  expect(await Promise.race([decision, Promise.resolve('waiting')])).toBe('waiting');
  expect(approvals.hasPending(other.id)).toBe(true);
  db.exec('DROP TRIGGER blocked');
  expect((await app.inject(request)).statusCode).toBe(200);
  expect(await Promise.race([decision, Promise.resolve('waiting')])).toBe('rejected');
  controller.abort();
  expect(agents.get(other.id).runtimeStatus).toBe('idle');
  expect(chat.detail(other.id).activeRuns).toEqual([]);
  expect(agents.runs(other.id)).toMatchObject([
    { id: unrelated.id, status: 'queued' }, { id: followup.id, status: 'cancelled' }, { id: run.id, status: 'cancelled' },
  ]);
});

it('does not start queued work during deletion preflight and resumes it after the guard rejects', async () => {
  const { app, db, services: { agents, orchestrator, worktrees } } = server;
  const { id } = create();
  db.prepare('UPDATE agents SET worktree_enabled=1 WHERE id=?').run(id);
  const run = insertQueuedRun(db, { agentId: id, triggerType: 'progress_report', promptText: 'go' });
  let during: string | undefined;
  vi.spyOn(worktrees, 'inspectForDelete').mockImplementationOnce(async () => {
    server.startRuntime();
    await orchestrator.waitForIdle();
    during = agents.runs(id)[0]!.status;
    return { enabled: true, exists: true, dirtyFilesCount: 1, aheadCount: 0, merged: true, unsafe: true };
  });
  const response = await app.inject({ method: 'DELETE', url: url(id) });
  expect(response.statusCode).toBe(409);
  expect(during).toBe('queued');
  db.prepare('UPDATE agents SET worktree_enabled=0 WHERE id=?').run(id);
  await orchestrator.waitForIdle();
  expect(agents.runs(id)).toMatchObject([{ id: run.id, status: 'succeeded' }]);
});

it('tolerates missing uploads and never unlinks a path outside storage after commit', async () => {
  const { app, db } = server;
  const { id } = create();
  const outside = join(dir, 'keep.txt');
  writeFileSync(outside, 'keep');
  const insert = db.prepare(`INSERT INTO attachments
    (id,owner_type,owner_id,original_name,stored_rel_path,mime_type,size_bytes,created_at)
    VALUES (?,'agent_avatar',?,'a.gif',?,'image/gif',0,?)`);
  for (const path of ['missing.gif', '../keep.txt']) insert.run(path, id, path, new Date().toISOString());
  expect((await app.inject({ method: 'DELETE', url: url(id) })).json()).toEqual({ ok: true, id, deletedPostIds: [] });
  expect(db.prepare('SELECT * FROM attachments').all()).toEqual([]);
  expect(readFileSync(outside, 'utf8')).toBe('keep');
});

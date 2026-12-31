import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { isNoUpdateResponse, type AdapterType, type Agent, type AgentRun, type Attachment, type RunUsage, type RunStatus } from '@z/shared';
import type { AdapterRunResult, AgentAdapter } from '../adapters/agentAdapter.js';
import { promptRevision, type PromptState } from '../adapters/cliInput.js';
import { transaction } from '../db/database.js';
import type { McpRevokeResult, McpServer } from '../mcp/server.js';
import { HttpError } from '../utils/errors.js';
import { mergeEvidence } from '../utils/evidence.js';
import { snapshotGit, collectGitEvidence } from '../utils/gitEvidence.js';
import { hostWorkspacePath, resolveUploadPath } from '../utils/paths.js';
import { type AgentService, runFromRow, turnFromRow, turnsFromRows } from './agentService.js';
import { type ApprovalService, PlanSchema } from './approvalService.js';
import { pendingUpdates, recordBackground, syncUpdates } from './backgroundUpdates.js';
import { documentExcerpts, referencedDocuments } from './documentText.js';
import type { FeedService } from './feedService.js';
import { fallbackSummary, handoffInput, previewHandoff } from './handoffService.js';
import { nativeSkillRuntimeKey, type NativeSkillService } from './nativeSkillService.js';
import { broadcastNotifications } from './notificationService.js';
import { runLog } from './runLog.js';
import { insertQueuedRun, isDirectMessageRun, isWorkspaceChanging, recordTurn, type QueuedRunInput } from './runQueue.js';
import type { SkillService } from './skillService.js';
import type { SseHub } from './sseHub.js';
import type { UploadService } from './uploadService.js';
import type { WorktreeService } from './worktreeService.js';

const structuredPlan = z.object({ needsApproval: PlanSchema, replyText: z.string().optional() });
function parsePlan(result: AdapterRunResult): AdapterRunResult {
  if (result.needsApproval || !result.replyText.trimStart().startsWith('{')) return result;
  try {
    const plan = structuredPlan.parse(JSON.parse(result.replyText));
    return { ...result, needsApproval: plan.needsApproval, replyText: plan.replyText || plan.needsApproval.planSummary };
  } catch {
    return result;
  }
}

interface ActiveRun {
  id: string;
  controller: AbortController;
  done: Promise<void>;
}

export class RunOrchestrator {
  private readonly active = new Map<string, ActiveRun>();
  private readonly rollovers = new Map<string, Promise<unknown>>();
  private readonly shutdown = new AbortController();
  private pending?: NodeJS.Immediate;
  private started = false;

  constructor(
    private readonly db: DatabaseSync, private readonly agents: AgentService, private readonly feed: FeedService,
    private readonly approvals: ApprovalService, private readonly sse: SseHub, private readonly mcp: McpServer,
    private readonly adapters: Record<AdapterType, AgentAdapter>, private readonly uploadsRoot: string,
    private readonly worktrees: WorktreeService, private readonly skills: SkillService,
    private readonly nativeSkills: NativeSkillService,
    private readonly onUserActivity?: (agentId: string) => void,
    private readonly uploads?: UploadService,
  ) {}

  start() {
    if (this.started) return;
    const recovered = transaction(this.db, () => {
      this.db.exec(`UPDATE agents SET runtime_status='idle' WHERE id IN
        (SELECT agent_id FROM agent_runs WHERE status='running')`);
      const stale = this.db.prepare(`UPDATE agent_runs SET status='failed', finished_at=?, error_message=?
        WHERE status='running' RETURNING id`).all(new Date().toISOString(), '服务重启，上次运行已中断');
      for (const row of stale) this.approvals.expire(String(row.id));
      this.db.prepare(`UPDATE agent_runs SET finished_at=?
        WHERE status='awaiting_approval' AND finished_at IS NULL`).run(new Date().toISOString());
      return stale.length;
    });
    if (recovered) broadcastNotifications(this.db, this.sse);
    this.started = true;
    this.wake();
  }

  isBusy(agentId: string): boolean {
    return this.active.has(agentId) || this.rollovers.has(agentId) || isWorkspaceChanging(this.db, agentId) ||
      Boolean(this.db.prepare("SELECT 1 FROM agent_runs WHERE agent_id=? AND status IN ('queued','running') LIMIT 1").get(agentId));
  }

  enqueueRun(input: QueuedRunInput): AgentRun {
    this.agents.requireTriggerable(input.agentId);
    const run = insertQueuedRun(this.db, input);
    this.notifyQueued(run);
    return run;
  }

  notifyQueued(run: AgentRun) {
    this.onUserActivity?.(run.agentId);
    this.sse.broadcast({ type: 'run.status', data: run });
    this.wake();
  }

  isRollingOver(agentId: string): boolean {
    return this.rollovers.has(agentId);
  }

  assertSegmentReady(agentId: string) {
    if (this.isRollingOver(agentId)) throw new HttpError(409, '对话正在切段，请稍后重试');
  }

  wake() {
    if (!this.started || this.pending || this.shutdown.signal.aborted) return;
    this.pending = setImmediate(() => {
      this.pending = undefined;
      const queued = this.db.prepare(`SELECT agent_id FROM agent_runs WHERE status='queued'
        GROUP BY agent_id ORDER BY min(rowid)`).all();
      for (const row of queued) {
        const id = String(row.agent_id);
        if (!this.active.has(id) && !this.rollovers.has(id) && !isWorkspaceChanging(this.db, id)) this.startNext(id);
      }
    });
  }

  private startNext(agentId: string) {
    const agent = this.agents.get(agentId);
    if (agent.lifecycleStatus === 'archived') {
      this.cancelQueued(agentId);
      return;
    }
    const run = transaction(this.db, () => {
      const row = this.db.prepare(`UPDATE agent_runs SET status='running', started_at=?
        WHERE id=(SELECT id FROM agent_runs WHERE agent_id=? AND status='queued' ORDER BY created_at,rowid LIMIT 1)
        AND status='queued' RETURNING *`).get(new Date().toISOString(), agentId);
      if (!row) return;
      this.db.prepare("UPDATE agents SET runtime_status='running' WHERE id=?").run(agentId);
      return runFromRow(row);
    });
    if (!run) return;
    this.onUserActivity?.(agentId);
    const controller = new AbortController();
    const done = Promise.resolve().then(() => this.execute(run, controller.signal)).finally(() => {
      this.active.delete(agentId);
      this.wake();
    });
    this.active.set(agentId, { id: run.id, controller, done });
    this.broadcastStatus(run);
  }

  private broadcastStatus(run: AgentRun) {
    this.sse.broadcast({ type: 'run.status', data: run });
    this.sse.broadcast({ type: 'agent.status', data: this.agents.get(run.agentId) });
  }

  private context(run: AgentRun) {
    if (run.triggerType === 'direct_message') {
      const row = this.db.prepare(`SELECT * FROM conversation_turns
        WHERE agent_id=? AND run_id=? AND role='user'`).get(run.agentId, run.id);
      if (!row) throw new Error('私聊消息不存在，无法回复');
      const turn = turnFromRow(this.db, row);
      return { attachments: turn.attachments, prompt: turn.content };
    }
    if (isDirectMessageRun(run)) return { attachments: [], prompt: run.promptText };
    const attachments: Attachment[] = [];
    let postContext: string | undefined;
    if (run.postId) {
      const post = this.feed.getPost(run.postId);
      const trigger = run.triggerCommentId
        ? post.comments.find(comment => comment.id === run.triggerCommentId) : undefined;
      const parent = trigger?.parentCommentId
        ? post.comments.find(comment => comment.id === trigger.parentCommentId) : undefined;
      attachments.push(...post.attachments);
      if (parent) attachments.push(...parent.attachments);
      if (trigger) attachments.push(...trigger.attachments);
      if (run.triggerType !== 'human_post_mention') {
        postContext = '原动态：\n' + post.body;
        if (parent) postContext += '\n\n被回复评论：\n' + parent.body;
      }
    } else if (['comment', 'human_post_mention'].includes(run.triggerType)) {
      throw new Error('原动态不存在，无法回复');
    }
    const prompt = postContext ? postContext + '\n\n用户留言：\n' + run.promptText : run.promptText;
    return { attachments, prompt, postContext };
  }

  private history(agent: Agent, run?: AgentRun) {
    const rows = this.db.prepare(`SELECT t.* FROM conversation_turns t LEFT JOIN agent_runs r ON r.id=t.run_id
      WHERE t.agent_id=? AND t.segment_index=? AND t.run_id IS NOT ?
        AND (? OR coalesce(r.trigger_type,'') NOT IN ('cron','cron_catch_up'))
        AND NOT ((coalesce(r.trigger_type,'')='direct_message' OR
          (coalesce(r.trigger_type,'')='approval_followup' AND r.post_id IS NULL)) AND r.started_at IS NULL)
      ORDER BY t.created_at, t.rowid`).all(agent.id, agent.segmentIndex, run?.id ?? '', run ? 0 : 1);
    return turnsFromRows(this.db, rows);
  }

  private async execute(run: AgentRun, signal: AbortSignal) {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const log = runLog(this.db, this.sse, run);
    const usage: RunUsage = {};
    let toolCalls = 0;
    let firstResponseMs: number | undefined;
    const respond = (text: string) => { if (text.trim()) firstResponseMs ??= elapsed(); };
    const ephemeralSession = run.triggerType === 'cron' || run.triggerType === 'cron_catch_up';
    let accepted: PromptState | undefined;
    const updates = ephemeralSession ? [] : pendingUpdates(this.db, run.agentId, 10);
    let status: RunStatus = 'failed';
    let error: string | null = null;
    let mcpResult: McpRevokeResult | undefined;
    let published = false;
    try {
      const agent = this.agents.get(run.agentId);
      if (agent.lifecycleStatus === 'archived') {
        status = 'cancelled';
        return;
      }
      signal.throwIfAborted();
      const { attachments, prompt, postContext } = this.context(run);
      const turns = ephemeralSession ? [] : this.history(agent, run);
      const files = run.triggerType === 'direct_message' && !attachments.length
        ? referencedDocuments(prompt, turns) : attachments;
      const resolved = files.map(file => ({
        ...file, localSourcePath: resolveUploadPath(this.uploadsRoot, file.storedRelPath),
      }));
      const documents = run.triggerType === 'direct_message'
        ? await documentExcerpts(resolved, signal, log.onStep) : undefined;
      signal.throwIfAborted();
      const allowInlineInvocations = ['human_post_mention', 'comment', 'direct_message'].includes(run.triggerType);
      const { equipped: skills, invoked } = this.skills.resolveGroups(agent, run.promptText, allowInlineInvocations);
      if (run.triggerType !== 'direct_message') {
        const turn = recordTurn(this.db, agent, 'user', prompt, run.id, attachments);
        this.sse.broadcast({ type: 'turn.created', data: turn });
      }
      const permissionMode = run.permissionOverride ?? agent.permissionMode;
      const executionCwd = agent.worktreeEnabled ? await this.worktrees.ensureReady(agent, signal) : agent.workspacePath;
      const runtime = { ...agent, workspacePath: executionCwd,
        ...(ephemeralSession && { sessionRef: null, rolloverSummary: '', contextUsage: null }) };
      const runtimeKey = nativeSkillRuntimeKey(runtime);
      const nativeSkill = allowInlineInvocations
        ? await this.nativeSkills.resolveForRun(runtime, run.promptText, new Set([...skills, ...invoked].map(skill => skill.slug)))
        : undefined;
      signal.throwIfAborted();
      const { wslDistro } = agent.adapterConfig;
      const gitCwd = hostWorkspacePath(executionCwd, wslDistro);
      const captureGit = agent.adapterType === 'acp' || agent.worktreeEnabled || permissionMode !== 'safe_approval';
      const before = captureGit && gitCwd ? await snapshotGit(gitCwd, signal) : undefined;
      signal.throwIfAborted();
      const adapter = this.adapters[agent.adapterType];
      const mcp = !wslDistro && agent.adapterType !== 'pi_rpc'
        ? this.mcp.open(run, signal, gitCwd ?? undefined) : undefined;
      let result: AdapterRunResult;
      const previous = ephemeralSession ? null : this.db.prepare('SELECT prompt_state_json FROM agents WHERE id=?').get(agent.id);
      const promptState: PromptState | undefined = previous?.prompt_state_json ? JSON.parse(String(previous.prompt_state_json)) : undefined;
      let sessionRef = runtime.sessionRef;
      const onSessionRef = (ref: string | null) => {
        if (ephemeralSession || (signal.aborted && ref !== null) || sessionRef === ref) return;
        this.db.prepare('UPDATE agents SET session_ref=?, prompt_state_json=NULL, context_usage_json=NULL, updated_at=? WHERE id=?')
          .run(ref, new Date().toISOString(), agent.id);
        sessionRef = ref;
        this.sse.broadcast({ type: 'agent.updated', data: this.agents.get(agent.id) });
      };
      try {
        result = await adapter.run({
          agent: runtime, run, turns, signal, permissionMode, mcp, ephemeralSession, promptState,
          onSessionRef: ephemeralSession ? undefined : onSessionRef, invokedSkills: invoked,
          backgroundUpdates: updates.filter(update => !run.postId || update.postId !== run.postId).map(update => update.text),
          onUsage: update => {
            Object.assign(usage, update.usage);
            if (ephemeralSession || this.shutdown.signal.aborted) return;
            const context = { ...update.context, measuredAt: new Date().toISOString(), segmentIndex: agent.segmentIndex };
            const changed = this.db.prepare(`UPDATE agents SET context_usage_json=? WHERE id=? AND segment_index=?
              AND session_ref IS ?`).run(JSON.stringify(context), agent.id, agent.segmentIndex, sessionRef);
            if (changed.changes) this.sse.broadcast({ type: 'agent.updated', data: this.agents.get(agent.id) });
          },
          prompt: nativeSkill ? run.promptText : prompt, postContext: nativeSkill ? postContext : undefined, nativeSkill,
          onNativeCommands: ephemeralSession ? undefined : commands => this.nativeSkills.recordRuntimeCommands(agent.id, runtimeKey, commands),
          requestApproval: (plan, requestSignal) => {
            requestSignal.throwIfAborted();
            if (isDirectMessageRun(run)) {
              return this.approvals.createLiveApproval(run, null, null, plan, requestSignal);
            }
            const postId = run.postId ?? this.approvals.forRun(run.id)?.postId ??
              this.feed.createAgentPost(agent.id, { body: plan.planSummary,
                source: run.triggerType === 'progress_report' ? 'progress_report' : 'system' }, mcp?.scheduledPostId).id;
            const decision = this.approvals.createLiveApproval(run, postId, run.triggerCommentId, plan, requestSignal);
            if (postId && run.postId && agent.lifecycleStatus === 'active') this.feed.setPostAttention(postId, true);
            return decision;
          },
          onSessionDiscarded: ephemeralSession ? undefined : ref => { if (!agent.sessionRef && sessionRef === ref) onSessionRef(null); },
          onStep: step => { toolCalls++; respond(step); log.onStep(step); },
          onLog: text => { respond(text); log.onLog(text); },
          attachments: resolved, documents, skills,
        });
      } finally {
        if (mcp) mcpResult = this.mcp.revoke(mcp.token);
      }
      Object.assign(usage, result.usage);
      respond(result.replyText);
      signal.throwIfAborted();
      if (result.sessionRef !== undefined) onSessionRef(result.sessionRef);
      const draft = mcpResult?.draft;
      if (ephemeralSession && isNoUpdateResponse(result.replyText)) {
        if (draft && this.approvals.forRun(run.id)?.postId === draft.postId) {
          this.feed.finishScheduledApproval(agent.id, draft.postId);
        }
        status = 'skipped_no_update';
        return;
      }
      if (permissionMode === 'safe_approval') result = parsePlan(result);
      else result = { ...result, needsApproval: undefined };
      if (before) {
        const git = await collectGitEvidence(gitCwd, before, signal);
        signal.throwIfAborted();
        result.evidence = mergeEvidence(result.evidence, git);
      }
      status = this.publish(agent, run, result, mcpResult);
      published = true;
      if (!ephemeralSession && sessionRef) accepted = { ...promptRevision({ agent, skills, permissionMode, mcp }), sessionRef };
    } catch (err) {
      if (signal.aborted) status = 'cancelled';
      else error = err instanceof Error ? err.message : String(err);
    } finally {
      log.close();
      if (!published && this.uploads) {
        const orphanIds = [...(mcpResult?.draft?.attachmentIds ?? []), ...(mcpResult?.attachmentIds ?? [])];
        if (orphanIds.length) await this.uploads.deleteUnclaimed(orphanIds).catch(() => {});
      }
      this.finish(run, status, error, { ...usage, toolCalls, firstResponseMs, durationMs: elapsed() },
        updates.map(update => update.id), accepted);
    }
  }

  private publish(agent: Agent, run: AgentRun, result: AdapterRunResult, mcpResult?: McpRevokeResult): RunStatus {
    const draft = mcpResult?.draft;
    const publishedPostId = mcpResult?.publishedPostId;
    const publishedCommentId = mcpResult?.publishedCommentId;
    const attachmentIds = [...new Set([...(draft?.attachmentIds ?? []), ...(mcpResult?.attachmentIds ?? [])])];
    const stagedAttachments = attachmentIds.length ? attachmentIds : undefined;
    let approval = this.approvals.forRun(run.id);
    const plan = draft?.approval?.plan ?? result.needsApproval;
    const direct = isDirectMessageRun(run);
    const update = draft?.update?.body;
    const reply = result.replyText.trim();
    const evidence = result.evidence;
    if (direct) {
      const body = (reply || update) || plan?.planSummary || approval?.planSummary || '';
      if (!body && !attachmentIds.length) throw new Error('Agent 未返回正文');
      const merged = mergeEvidence(draft?.update?.evidence, evidence);
      const meta = Object.keys(merged).length ? { ...result.meta, evidence: merged } : result.meta;
      const turn = transaction(this.db, () =>
        recordTurn(this.db, agent, 'assistant', body, run.id, { attachmentIds: stagedAttachments }, meta));
      this.sse.broadcast({ type: 'turn.created', data: turn });
      if (plan && approval?.status !== 'pending') {
        approval = this.approvals.create(run, null, null, plan, draft?.approval?.id);
      }
      return approval?.status === 'pending' ? 'awaiting_approval' : 'succeeded';
    }
    let postId: string | null = run.postId ?? publishedPostId ?? approval?.postId ?? null;
    let commentId: string | null = null;
    let body = (update || reply) || plan?.planSummary || approval?.planSummary || '';
    let publishedAttachments: Attachment[] = [];
    if (draft && postId === draft.postId) {
      if (!body && !attachmentIds.length) throw new Error('Agent 未返回正文');
      const finished = this.feed.finishScheduledApproval(agent.id, postId, {
        ...draft.update, body, attachmentIds: stagedAttachments, evidence: mergeEvidence(draft.update?.evidence, evidence),
      });
      publishedAttachments = finished.attachments;
    } else if (run.postId && publishedCommentId) {
      const updated = this.feed.updateAgentComment(agent.id, publishedCommentId, {
        body: reply || undefined, evidence, attachmentIds: stagedAttachments,
      });
      postId = run.postId;
      commentId = updated.id;
      body = updated.body;
      publishedAttachments = updated.attachments;
    } else if (!run.postId && publishedPostId) {
      const updated = this.feed.updateAgentPost(agent.id, publishedPostId, {
        evidence, attachmentIds: stagedAttachments,
      });
      postId = updated.id;
      body = updated.body;
      publishedAttachments = updated.attachments;
    } else if (postId) {
      if (!body && !attachmentIds.length) throw new Error('Agent 未返回正文');
      const comment = this.feed.createAgentComment(agent.id, postId, {
        body, evidence, attachmentIds: stagedAttachments, runId: run.id, parentCommentId: run.triggerCommentId,
      });
      commentId = comment.id;
      publishedAttachments = comment.attachments;
    } else {
      if (!body && !attachmentIds.length) throw new Error('Agent 未返回正文');
      const source = run.triggerType === 'progress_report' ? 'progress_report' : 'cron';
      const created = this.feed.createAgentPost(agent.id, {
        ...draft?.update, body, attachmentIds: stagedAttachments, evidence: mergeEvidence(draft?.update?.evidence, evidence), source,
      }, draft?.postId);
      postId = created.id;
      publishedAttachments = created.attachments;
    }
    if (run.triggerType === 'cron' || run.triggerType === 'cron_catch_up') {
      recordBackground(this.db, 'cron', agent.id, run.id, postId, body, mergeEvidence(draft?.update?.evidence, evidence));
    }
    if (!run.postId) this.db.prepare('UPDATE agent_runs SET post_id=? WHERE id=?').run(postId, run.id);
    const turn = recordTurn(this.db, agent, 'assistant', body, run.id, publishedAttachments, result.meta);
    this.sse.broadcast({ type: 'turn.created', data: turn });
    if (!approval && plan) {
      approval = this.approvals.create(run, postId, commentId, plan, draft?.approval?.id);
    }
    if (approval?.status === 'pending') return 'awaiting_approval';
    if (!commentId) {
      this.db.prepare(`UPDATE agents SET adapter_config_json=json_set(adapter_config_json,'$.lastSummary',?)
        WHERE id=?`).run(body.replace(/\s+/g, ' ').slice(0, 500), agent.id);
    }
    return 'succeeded';
  }

  private finish(run: AgentRun, status: RunStatus, error: string | null, usage: RunUsage,
    delivered: string[], accepted?: PromptState) {
    const unread = status === 'succeeded' && isDirectMessageRun(run);
    const { ended, expired } = transaction(this.db, () => {
      if (status === 'succeeded' || status === 'awaiting_approval') {
        syncUpdates(this.db, run.agentId, delivered);
        if (accepted) this.db.prepare(`UPDATE agents SET prompt_state_json=? WHERE id=? AND segment_index=? AND session_ref=?`)
          .run(JSON.stringify(accepted), run.agentId, accepted.segmentIndex, accepted.sessionRef);
      }
      const row = this.db.prepare(`UPDATE agent_runs SET status=?, finished_at=?, error_message=?, usage_json=?
        WHERE id=? RETURNING *`).get(status, new Date().toISOString(), error, JSON.stringify(usage), run.id);
      const expired = status === 'awaiting_approval' || status === 'succeeded' ? undefined : this.approvals.expire(run.id);
      const runtime = status === 'failed' ? 'error' : this.approvals.hasPending(run.agentId) ? 'awaiting_approval' : 'idle';
      this.db.prepare('UPDATE agents SET runtime_status=?, updated_at=? WHERE id=?')
        .run(runtime, new Date().toISOString(), run.agentId);
      if (unread) {
        this.db.prepare(`INSERT INTO unread_chat_replies (agent_id, run_id) VALUES (?, ?)
          ON CONFLICT(agent_id) DO UPDATE SET run_id=excluded.run_id`).run(run.agentId, run.id);
      }
      return { ended: runFromRow(row!), expired };
    });
    if (expired) this.sse.broadcast({ type: 'approval.updated', data: expired });
    if (expired || ended.status === 'failed') broadcastNotifications(this.db, this.sse);
    this.broadcastStatus(ended);
    if (unread) this.sse.broadcast({ type: 'chat.unread', data: { agentId: run.agentId, runId: run.id, unread: true } });
  }

  private cancelQueued(agentId: string, runId?: string) {
    const rows = this.db.prepare(`UPDATE agent_runs SET status='cancelled',finished_at=?
      WHERE agent_id=? AND status='queued' AND (? IS NULL OR id=?) RETURNING *`)
      .all(new Date().toISOString(), agentId, runId ?? null, runId ?? null);
    for (const row of rows) this.sse.broadcast({ type: 'run.status', data: runFromRow(row) });
  }

  onThreadsDeleted(approvalIds: string[], runIds: string[]) {
    // Release approval listeners before aborting: their rows have already cascaded away.
    this.approvals.rejectDeleted(approvalIds);
    const runs = this.db.prepare('SELECT * FROM agent_runs WHERE id IN (SELECT value FROM json_each(?))');
    for (const row of runs.all(JSON.stringify(runIds))) {
      const run = runFromRow(row);
      const current = this.active.get(run.agentId);
      if (current?.id === run.id) current.controller.abort();
      else this.broadcastStatus(run);
    }
  }

  async stopRun(id: string) {
    const row = this.db.prepare('SELECT * FROM agent_runs WHERE id=?').get(id);
    if (!row) throw new HttpError(404, '运行记录不存在');
    const run = runFromRow(row);
    if (run.status === 'queued') this.cancelQueued(run.agentId, id);
    const current = this.active.get(run.agentId);
    if (current?.id === id) {
      current.controller.abort();
      await Promise.all([current.done, this.adapters.acp.disposeAgent?.(run.agentId)]);
    }
    return runFromRow(this.db.prepare('SELECT * FROM agent_runs WHERE id=?').get(id)!);
  }

  async stopAgent(id: string) {
    this.agents.get(id);
    this.cancelQueued(id);
    const current = this.active.get(id);
    current?.controller.abort();
    await Promise.all([current?.done, this.adapters.acp.disposeAgent?.(id)]);
    return this.agents.get(id);
  }

  private async withRollover<Result>(id: string, action: (agent: Agent) => Promise<Result>) {
    const agent = this.agents.get(id);
    if (agent.runtimeStatus === 'running' || this.active.has(id) || this.rollovers.has(id) || isWorkspaceChanging(this.db, id)) {
      throw new HttpError(409, '运行中无法切段');
    }
    if (this.db.prepare(`SELECT 1 FROM agent_runs WHERE agent_id=? AND status='queued'
      AND trigger_type='direct_message'`).get(id)) throw new HttpError(409, '私聊消息排队中，暂时无法切段');
    const work = action(agent).finally(() => {
      this.rollovers.delete(id);
      this.wake();
    });
    this.rollovers.set(id, work);
    return work;
  }

  previewRollover(id: string) {
    return this.withRollover(id, agent => {
      const input = handoffInput(agent, this.history(agent), pendingUpdates(this.db, id).map(update => update.text));
      return previewHandoff(agent, input, this.adapters[agent.adapterType], this.shutdown.signal);
    });
  }

  rollover(id: string, summary?: string) {
    return this.withRollover(id, async agent => {
      this.onUserActivity?.(id);
      const updates = pendingUpdates(this.db, id);
      const content = summary ?? fallbackSummary(handoffInput(agent, this.history(agent), updates.map(update => update.text)));
      await this.adapters.acp.disposeAgent?.(id);
      this.shutdown.signal.throwIfAborted();
      const turn = transaction(this.db, () => {
        this.db.prepare(`UPDATE agents SET rollover_summary=?, session_ref=NULL, segment_index=segment_index+1,
          prompt_state_json=NULL, context_usage_json=NULL, updated_at=? WHERE id=?`).run(content, new Date().toISOString(), id);
        syncUpdates(this.db, id, updates.map(update => update.id));
        return recordTurn(this.db, this.agents.get(id), 'system', content, null, [], { rollover: true });
      });
      this.sse.broadcast({ type: 'turn.created', data: turn });
      const updated = this.agents.get(id);
      this.nativeSkills.clear(id);
      this.sse.broadcast({ type: 'agent.updated', data: updated });
      return updated;
    });
  }

  async waitForIdle() {
    while (this.pending || this.active.size || this.rollovers.size) {
      if (this.pending) await new Promise<void>(resolve => setImmediate(resolve));
      await Promise.all([...this.active.values()].map(run => run.done).concat(
        [...this.rollovers.values()].map(work => work.then(() => {}, () => {})),
      ));
    }
  }

  async close() {
    this.shutdown.abort();
    clearImmediate(this.pending);
    this.pending = undefined;
    for (const run of this.active.values()) run.controller.abort();
    await this.waitForIdle();
    await this.adapters.acp.closeAll?.();
  }
}

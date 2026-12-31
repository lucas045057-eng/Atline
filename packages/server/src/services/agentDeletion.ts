import type { DatabaseSync } from 'node:sqlite';
import { AgentDeletePreviewSchema, type Agent, type AgentDeletePreview } from '@z/shared';
import { transaction } from '../db/database.js';
import type { AgentService } from './agentService.js';
import { clearSeenThreads } from './notificationService.js';
import type { RunOrchestrator } from './runOrchestrator.js';
import { isWorkspaceChanging } from './runQueue.js';
import type { SettingsService } from './settingsService.js';
import type { WorktreeService } from './worktreeService.js';

export async function previewAgentDeletion(db: DatabaseSync, agent: Agent, orchestrator: RunOrchestrator,
  worktrees: WorktreeService): Promise<AgentDeletePreview> {
  const { id, displayName } = agent;
  const isBusy = isWorkspaceChanging(db, id) || orchestrator.isRollingOver(id) ||
    Boolean(db.prepare(`SELECT 1 FROM agent_runs WHERE agent_id=? AND status IN ('queued','running','awaiting_approval')
      UNION ALL SELECT 1 FROM autonomous_runs WHERE agent_id=? AND status='running' LIMIT 1`).get(id, id));
  const counts = db.prepare(`SELECT
    (SELECT count(*) FROM posts WHERE author_type='agent' AND author_agent_id=:id) AS posts,
    (SELECT count(*) FROM comments WHERE author_type='agent' AND author_agent_id=:id) AS comments,
    (SELECT count(*) FROM conversation_turns WHERE agent_id=:id) AS turns,
    (SELECT count(*) FROM agent_runs WHERE agent_id=:id) AS runs,
    (SELECT count(*) FROM approval_requests WHERE agent_id=:id AND status='pending') AS pendingApprovals,
    (SELECT count(*) FROM agent_list_members WHERE agent_id=:id) AS lists,
    (SELECT count(*) FROM agent_skills WHERE agent_id=:id) AS skills`).get({ id });
  return AgentDeletePreviewSchema.parse({
    agentId: id, displayName, isBusy, counts, worktree: await worktrees.inspectForDelete(agent),
  });
}

export function deleteAgentRows(db: DatabaseSync, agents: AgentService, settings: SettingsService, id: string,
  deletePosts: boolean) {
  return transaction(db, () => {
    const agent = agents.get(id);
    const ids = (sql: string, value = id) => db.prepare(sql).all(value).map(row => String(row.id));
    const turnIds = ids('SELECT id FROM conversation_turns WHERE agent_id=?');
    const runIds = ids('SELECT id FROM agent_runs WHERE agent_id=?');
    const affectedPosts = ids('SELECT DISTINCT post_id AS id FROM approval_requests WHERE agent_id=? AND post_id IS NOT NULL');
    const deletedPostIds = deletePosts ? ids("SELECT id FROM posts WHERE author_type='agent' AND author_agent_id=?") : [];
    const deletedCommentIds = deletedPostIds.length
      ? ids('SELECT id FROM comments WHERE post_id IN (SELECT value FROM json_each(?))', JSON.stringify(deletedPostIds)) : [];

    const avatarId = /^\/api\/uploads\/([^/?#]+)$/.exec(agent.avatar)?.[1] ?? null;
    const attachments = db.prepare(`SELECT id,stored_rel_path FROM attachments a WHERE (
        (owner_type='turn' AND owner_id IN (SELECT value FROM json_each(?)))
        OR (owner_type='agent_avatar' AND owner_id=?)
        OR (id=? AND (owner_type='agent_avatar' OR owner_id IS NULL))
        OR (owner_type='post' AND owner_id IN (SELECT value FROM json_each(?)))
        OR (owner_type='comment' AND owner_id IN (SELECT value FROM json_each(?)))
      ) AND '/api/uploads/' || a.id <> ?
      AND NOT EXISTS (SELECT 1 FROM agents WHERE id<>? AND avatar='/api/uploads/' || a.id)`)
      .all(JSON.stringify(turnIds), id, avatarId, JSON.stringify(deletedPostIds), JSON.stringify(deletedCommentIds),
        settings.humanProfile.avatar, id);

    const unbookmark = db.prepare('DELETE FROM bookmarks WHERE target_type=? AND target_id IN (SELECT value FROM json_each(?))');
    unbookmark.run('turn', JSON.stringify(turnIds));
    if (deletePosts) {
      unbookmark.run('post', JSON.stringify(deletedPostIds));
      unbookmark.run('comment', JSON.stringify(deletedCommentIds));
    }
    db.prepare(`DELETE FROM notification_dismissals WHERE kind='run_failed'
      AND target_id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(runIds));
    db.prepare('DELETE FROM attachments WHERE id IN (SELECT value FROM json_each(?))')
      .run(JSON.stringify(attachments.map(row => row.id)));

    const cancelled = deletedPostIds.length ? deleteThreads(db, id, deletedPostIds) : undefined;
    db.prepare('DELETE FROM approval_requests WHERE agent_id=?').run(id);
    db.prepare('DELETE FROM agent_runs WHERE agent_id=?').run(id);
    db.prepare('DELETE FROM conversation_turns WHERE agent_id=?').run(id);
    db.prepare('DELETE FROM cron_dispatches WHERE agent_id=?').run(id);
    db.prepare('DELETE FROM agents WHERE id=?').run(id);
    const deleted = new Set(deletedPostIds);
    clearSeenThreads(db, affectedPosts.filter(postId => !deleted.has(postId)));
    return { deletedPostIds, cancelled, storedRelPaths: attachments.map(row => String(row.stored_rel_path)) };
  });
}

// A post cascade also removes other agents' approvals and nulls their runs' post_id.
// Cancel work tied to those threads so an approved follow-up cannot become a direct message.
function deleteThreads(db: DatabaseSync, id: string, postIds: string[]) {
  const posts = JSON.stringify(postIds);
  const approvalIds = db.prepare(`SELECT id FROM approval_requests WHERE status='pending'
    AND post_id IN (SELECT value FROM json_each(?))`).all(posts).map(row => String(row.id));
  const now = new Date().toISOString();
  const cancelled = db.prepare(`UPDATE agent_runs SET status='cancelled', finished_at=coalesce(finished_at,?)
    WHERE agent_id<>? AND status IN ('queued','awaiting_approval')
    AND post_id IN (SELECT value FROM json_each(?)) RETURNING id,agent_id`).all(now, id, posts);
  db.prepare("DELETE FROM posts WHERE author_type='agent' AND author_agent_id=?").run(id);
  db.prepare(`UPDATE agents SET runtime_status='idle', updated_at=? WHERE runtime_status='awaiting_approval'
    AND id IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM approval_requests WHERE agent_id=agents.id AND status='pending')`)
    .run(now, JSON.stringify(cancelled.map(row => row.agent_id)));
  return { approvalIds, runIds: cancelled.map(row => String(row.id)) };
}

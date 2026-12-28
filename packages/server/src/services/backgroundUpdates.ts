import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { EvidenceBundle } from '@z/shared';

export function recordBackground(db: DatabaseSync, source: 'cron' | 'autonomous', agentId: string,
  runId: string, postId: string, body: string, evidence?: EvidenceBundle) {
  const references = [...evidence?.links ?? [], ...evidence?.artifacts ?? [], ...evidence?.filesChanged ?? []]
    .map(item => typeof item === 'string' ? item : item.url || item.path || item.name || item.title)
    .filter(Boolean).slice(0, 5).join('、').slice(0, 180);
  const excerpt = body.replace(/\s+/g, ' ').trim().slice(0, references ? 400 : 580);
  const summary = references ? excerpt + '（相关资料：' + references + '）' : excerpt;
  db.prepare(`INSERT INTO background_updates(id,agent_id,source,post_id,run_id,summary,created_at)
    VALUES (?,?,?,?,?,?,?)`).run(randomUUID(), agentId, source, postId, runId, summary, new Date().toISOString());
}

export function pendingUpdates(db: DatabaseSync, agentId: string, limit = -1) {
  return db.prepare(`SELECT id,post_id,source,summary FROM background_updates WHERE agent_id=? AND synced_at IS NULL
    ORDER BY created_at,rowid LIMIT ?`).all(agentId, limit).map(row => ({ id: String(row.id), postId: row.post_id,
    text: '[' + row.source + '] ' + row.summary }));
}

export function syncUpdates(db: DatabaseSync, agentId: string, ids: string[]) {
  if (ids.length) db.prepare(`UPDATE background_updates SET synced_at=? WHERE agent_id=? AND synced_at IS NULL
    AND id IN (SELECT value FROM json_each(?))`).run(new Date().toISOString(), agentId, JSON.stringify(ids));
}

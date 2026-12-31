import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentList, CreateAgentListInput, UpdateAgentListInput } from '@z/shared';
import { transaction } from '../db/database.js';
import { HttpError } from '../utils/errors.js';
import type { SseHub } from './sseHub.js';

export class ListService {
  constructor(private readonly db: DatabaseSync, private readonly sse: SseHub) {}

  list(): AgentList[] {
    return this.db.prepare(`SELECT *, (SELECT json_group_array(agent_id ORDER BY added_at, rowid)
      FROM agent_list_members WHERE list_id=agent_lists.id) AS members FROM agent_lists
      ORDER BY is_pinned DESC, CASE WHEN is_pinned THEN pin_order END, created_at, rowid`).all().map(row => ({
      id: String(row.id), name: String(row.name), description: String(row.description),
      isPinned: Boolean(row.is_pinned), pinOrder: Number(row.pin_order), agentIds: JSON.parse(String(row.members)),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    }));
  }

  create(input: CreateAgentListInput) {
    return this.save(randomUUID(), input, true);
  }

  update(id: string, input: UpdateAgentListInput) {
    return this.save(id, input, false);
  }

  private save(id: string, input: UpdateAgentListInput, creating: boolean) {
    transaction(this.db, () => {
      const current = this.db.prepare('SELECT * FROM agent_lists WHERE id=?').get(id);
      if (!creating && !current) throw new HttpError(404, '列表不存在');
      const pinned = input.isPinned ?? Boolean(current?.is_pinned);
      let order = Number(current?.pin_order ?? 0);
      if (pinned && !current?.is_pinned) {
        const stats = this.db.prepare(`SELECT count(*) AS total, coalesce(max(pin_order), -1) + 1 AS next
          FROM agent_lists WHERE is_pinned=1`).get()!;
        if (Number(stats.total) >= 5) throw new HttpError(409, '最多置顶 5 个列表');
        order = Number(stats.next);
      }
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO agent_lists (id,name,description,is_pinned,pin_order,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description,
        is_pinned=excluded.is_pinned, pin_order=excluded.pin_order, updated_at=excluded.updated_at`).run(
        id, input.name ?? String(current!.name), input.description ?? current?.description ?? '',
        Number(pinned), input.pinOrder ?? order, now, now);
      if (input.agentIds) {
        const ids = this.memberIds(input.agentIds);
        this.db.prepare('DELETE FROM agent_list_members WHERE list_id=?').run(id);
        this.db.prepare('INSERT INTO agent_list_members(list_id,agent_id,added_at) SELECT ?,value,? FROM json_each(?)')
          .run(id, now, ids);
      }
    });
    return this.publish().find(list => list.id === id)!;
  }

  private memberIds(agentIds: string[]) {
    const ids = JSON.stringify(agentIds);
    const missing = this.db.prepare('SELECT value FROM json_each(?) WHERE value NOT IN (SELECT id FROM agents)').get(ids);
    if (missing) throw new HttpError(400, '列表包含不存在的 Agent');
    return ids;
  }

  addAgents(listId: string, agentIds: string[]): AgentList {
    return this.changeMembers(listId, agentIds, 'add');
  }

  removeAgents(listId: string, agentIds: string[]): AgentList {
    return this.changeMembers(listId, agentIds, 'remove');
  }

  private changeMembers(listId: string, agentIds: string[], action: 'add' | 'remove') {
    transaction(this.db, () => {
      const now = new Date().toISOString();
      const result = this.db.prepare('UPDATE agent_lists SET updated_at=? WHERE id=?').run(now, listId);
      if (!result.changes) throw new HttpError(404, '列表不存在');
      const ids = this.memberIds(agentIds);
      if (action === 'add') {
        this.db.prepare(`INSERT OR IGNORE INTO agent_list_members(list_id,agent_id,added_at)
          SELECT ?,value,? FROM json_each(?) ORDER BY key`).run(listId, now, ids);
      } else {
        this.db.prepare(`DELETE FROM agent_list_members WHERE list_id=?
          AND agent_id IN (SELECT value FROM json_each(?))`).run(listId, ids);
      }
    });
    return this.publish().find(list => list.id === listId)!;
  }

  delete(id: string) {
    if (!this.db.prepare('DELETE FROM agent_lists WHERE id=?').run(id).changes) throw new HttpError(404, '列表不存在');
    this.publish();
    return { ok: true };
  }

  publish() {
    const data = this.list();
    this.sse.broadcast({ type: 'lists.updated', data });
    return data;
  }
}

import { useEffect, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import type { Agent, AgentDeletePreview, SseEvent } from '@z/shared';
import { api, del, errorText } from './api';
import { Modal, ModalExit } from './ui';
import './agents.css';

interface DeleteAgentProps {
  agents: Agent[];
  onEvent: (event: SseEvent) => void;
  onDeleted?: (deletedIds: string[]) => void;
  onClose: () => void;
}

const metrics = [
  ['turns', '私聊条数'], ['posts', '公开动态'], ['comments', '评论'], ['runs', '运行记录'],
  ['pendingApprovals', '待审批'], ['lists', '所属分组'], ['skills', '已绑技能'],
] as const;

export function DeleteAgentDialog({ agents, onEvent, onDeleted, onClose }: DeleteAgentProps) {
  const [targets, setTargets] = useState(agents);
  const [deleted, setDeleted] = useState<string[]>([]);
  const [previews, setPreviews] = useState<AgentDeletePreview[]>();
  const [previewError, setPreviewError] = useState('');
  const [failures, setFailures] = useState<string[]>([]);
  const [deletePosts, setDeletePosts] = useState(false);
  const [forceWorktree, setForceWorktree] = useState(false);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    Promise.all(targets.map(agent =>
      api<AgentDeletePreview>('/api/agents/' + encodeURIComponent(agent.id) + '/delete-preview', { signal })
        .catch(error => { throw new Error(agent.displayName + '：' + errorText(error)); })
    )).then(data => { if (!signal.aborted) setPreviews(data); })
      .catch(error => { if (!signal.aborted) setPreviewError(errorText(error)); });
    return () => controller.abort();
  }, [targets]);

  const unsafe = previews?.filter(item => item.worktree.unsafe) ?? [];
  const total = (key: keyof AgentDeletePreview['counts']) =>
    previews?.reduce((sum, item) => sum + item.counts[key], 0) ?? 0;
  const disabled = pending || !previews?.length || (unsafe.length > 0 && !forceWorktree);

  async function confirm() {
    if (disabled) return;
    setPending(true);
    setFailures([]);
    const deletedIds = [...deleted];
    const remaining: Agent[] = [];
    const errors: string[] = [];
    for (const agent of targets) {
      try {
        const result = await del<{ ok: true; id: string; deletedPostIds?: string[] }>(
          '/api/agents/' + encodeURIComponent(agent.id), { deletePosts, forceWorktree });
        onEvent({ type: 'agent.deleted', data: { id: agent.id, deletedPostIds: result.deletedPostIds } });
        deletedIds.push(agent.id);
      } catch (error) {
        remaining.push(agent);
        errors.push(agent.displayName + '：' + errorText(error));
      }
    }
    if (!remaining.length) {
      onDeleted?.(deletedIds);
      onClose();
      return;
    }
    setDeleted(deletedIds);
    setFailures(errors);
    setForceWorktree(false);
    setDeletePosts(false);
    setPreviews(undefined);
    setTargets(remaining);
    setPending(false);
  }

  return <Modal title={targets.length > 1 ? '批量删除 Agent' : '删除 Agent'} busy={pending} onClose={onClose}>
    <div className="agent-stack text-sm">
      {failures.length > 0 && <div className="error" role="alert">
        {deleted.length > 0 && <p>已删除 {deleted.length} 位，以下 Agent 未能删除。</p>}
        {failures.map((message, index) => <p key={index}>{message}</p>)}
      </div>}
      {previewError ? <div role="alert" className="error flex items-center justify-between gap-3">
        {previewError}
        <button className="btn shrink-0" onClick={() => { setPreviewError(''); setTargets([...targets]); }}>重试</button>
      </div> : !previews ? <p role="status" className="muted">正在读取删除影响…</p> : <>
        <ul className="agent-delete-targets">
          {previews.map(({ agentId, displayName, isBusy, worktree }) => <li key={agentId}>
            <strong>{displayName}</strong>
            {isBusy && <span className="agent-badge running">运行中</span>}
            {worktree.unsafe && <span className="agent-badge missing">Worktree 有未合并改动</span>}
          </li>)}
        </ul>
        <p>私聊和运行记录将永久删除。默认保留公开动态和评论，作者将显示为“已删除的 Agent”。</p>
        <dl className="agent-delete-counts">
          {metrics.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{total(key)}</dd></div>)}
        </dl>
        <div>
          <label className="agent-check">
            <input type="checkbox" checked={deletePosts} disabled={pending}
              onChange={event => setDeletePosts(event.target.checked)} />
            同时删除{targets.length > 1 ? '这些' : '该'} Agent 发布的 {total('posts')} 条公开动态（不可恢复）
          </label>
          {unsafe.length > 0 && <>
            <div className="agent-warning">
              <TriangleAlert size={17} />
              <div>{unsafe.map(({ agentId, displayName, worktree }) => <p key={agentId}>
                {displayName}：{worktree.error || `${worktree.dirtyFilesCount} 个文件有改动，${worktree.aheadCount} 个提交未合并。`}
              </p>)}</div>
            </div>
            <label className="agent-check">
              <input type="checkbox" checked={forceWorktree} disabled={pending}
                onChange={event => setForceWorktree(event.target.checked)} />
              我确认强制清理未合并的 Worktree
            </label>
          </>}
        </div>
      </>}
      <div className="flex justify-end gap-3">
        <ModalExit className="btn" onExit={onClose} disabled={pending}>取消</ModalExit>
        <button type="button" className="btn danger" disabled={disabled} onClick={confirm}>
          {pending ? '正在删除…' : '确认删除'}
        </button>
      </div>
    </div>
  </Modal>;
}

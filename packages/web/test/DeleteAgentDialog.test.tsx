import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { AgentDeletePreview } from '@z/shared';
import { DeleteAgentDialog } from '../src/DeleteAgentDialog';
import { agent } from './fixtures';

const preview: AgentDeletePreview = {
  agentId: 'a1', displayName: '常春藤', isBusy: false,
  counts: { turns: 17, posts: 8, comments: 7, runs: 6, pendingApprovals: 1, lists: 4, skills: 3 },
  worktree: { enabled: true, exists: true, unsafe: false, dirtyFilesCount: 0, aheadCount: 0, merged: true },
};

function show(agents = [agent()]) {
  const callbacks = { onEvent: vi.fn(), onDeleted: vi.fn(), onClose: vi.fn() };
  render(<DeleteAgentDialog agents={agents} {...callbacks} />);
  return callbacks;
}

it('预览删除影响，未合并的 Worktree 需要额外确认，公开动态默认保留', async () => {
  const fetcher = vi.fn(async (_path: string, options?: RequestInit) => Response.json(options?.method === 'DELETE'
    ? { ok: true, id: 'a1', deletedPostIds: ['p1'] }
    : { ...preview, worktree: { ...preview.worktree, unsafe: true, dirtyFilesCount: 5, aheadCount: 2, merged: false } }));
  vi.stubGlobal('fetch', fetcher);
  const { onEvent, onDeleted, onClose } = show();
  const confirm = screen.getByRole('button', { name: '确认删除' });
  expect(confirm).toBeDisabled();
  await screen.findByText('私聊条数');
  expect(fetcher.mock.calls[0]?.[0]).toBe('/api/agents/a1/delete-preview');
  for (const [key, count] of Object.entries({ 私聊条数: 17, 公开动态: 8, 评论: 7, 运行记录: 6, 待审批: 1, 所属分组: 4, 已绑技能: 3 })) {
    expect(screen.getByText(key).nextElementSibling).toHaveTextContent(String(count));
  }
  expect(screen.getByText(/5 个文件.*2 个提交/)).toBeVisible();
  const posts = screen.getByLabelText('同时删除该 Agent 发布的 8 条公开动态（不可恢复）');
  expect(posts).not.toBeChecked();
  fireEvent.click(posts);
  expect(confirm).toBeDisabled();
  fireEvent.click(screen.getByLabelText('我确认强制清理未合并的 Worktree'));
  expect(confirm).toBeEnabled();
  fireEvent.click(confirm);
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(fetcher).toHaveBeenCalledWith('/api/agents/a1', expect.objectContaining({
    method: 'DELETE', body: '{"deletePosts":true,"forceWorktree":true}',
  }));
  expect(onEvent).toHaveBeenCalledWith({ type: 'agent.deleted', data: { id: 'a1', deletedPostIds: ['p1'] } });
  expect(onDeleted).toHaveBeenCalledWith(['a1']);
});

it('预览失败后可重试，缺失的仓库展示检查错误，取消不删除', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ error: '无法预览' }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ ...preview, worktree: { ...preview.worktree, unsafe: true, error: '仓库不存在' } }));
  vi.stubGlobal('fetch', fetcher);
  const { onClose, onEvent } = show();
  expect(await screen.findByRole('alert')).toHaveTextContent('无法预览');
  expect(screen.getByRole('button', { name: '确认删除' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText(/仓库不存在/)).toBeVisible();
  expect(screen.getByRole('button', { name: '确认删除' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(onEvent).not.toHaveBeenCalled();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('确认时收到 WORKTREE_UNSAFE 会重新预览，不自动强制清理', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json(preview))
    .mockResolvedValueOnce(Response.json({ code: 'WORKTREE_UNSAFE', error: '工作区有新改动' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({
      ...preview, worktree: { ...preview.worktree, unsafe: true, dirtyFilesCount: 1 },
    }))
    .mockResolvedValueOnce(Response.json({ ok: true, id: 'a1' }));
  vi.stubGlobal('fetch', fetcher);
  const { onEvent, onClose } = show();
  await screen.findByText('公开动态');
  const confirm = screen.getByRole('button', { name: '确认删除' });
  fireEvent.click(confirm);
  expect(await screen.findByRole('alert')).toHaveTextContent('工作区有新改动');
  const force = await screen.findByLabelText('我确认强制清理未合并的 Worktree');
  expect(force).not.toBeChecked();
  expect(confirm).toBeDisabled();
  expect(onEvent).not.toHaveBeenCalled();
  fireEvent.click(force);
  fireEvent.click(confirm);
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(fetcher).toHaveBeenLastCalledWith('/api/agents/a1', expect.objectContaining({
    method: 'DELETE', body: '{"deletePosts":false,"forceWorktree":true}',
  }));
});

it('批量删除汇总影响并逐个提交，失败后仅重试剩余的 Agent', async () => {
  const other = agent({ id: 'a/2', displayName: '雏菊' });
  const failures = [Response.json({ error: '任务运行中' }, { status: 409 })];
  let finish!: (response: Response) => void;
  const first = new Promise<Response>(resolve => { finish = resolve; });
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path.endsWith('/delete-preview')) return Response.json(path.includes('a%2F2')
      ? { ...preview, agentId: other.id, displayName: other.displayName, isBusy: true }
      : { ...preview, worktree: { ...preview.worktree, unsafe: true, merged: false } });
    if (options?.method === 'DELETE' && path === '/api/agents/a1') return first;
    return failures.shift() ?? Response.json({ ok: true, id: other.id });
  });
  vi.stubGlobal('fetch', fetcher);
  const { onClose, onEvent, onDeleted } = show([agent(), other]);
  expect(await screen.findByText('运行中')).toBeVisible();
  expect(screen.getByText('Worktree 有未合并改动')).toBeVisible();
  expect(screen.getByText('私聊条数').nextElementSibling).toHaveTextContent('34');
  const remove = () => fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
  fireEvent.click(screen.getByLabelText('我确认强制清理未合并的 Worktree'));
  remove();
  expect(screen.getByRole('button', { name: '正在删除…' })).toBeDisabled();
  expect(fetcher).toHaveBeenCalledTimes(3);
  finish(Response.json({ ok: true, id: 'a1' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/雏菊.*任务运行中/);
  expect(onEvent).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();
  expect(onDeleted).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByRole('button', { name: '确认删除' })).toBeEnabled());
  remove();
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(onDeleted).toHaveBeenCalledWith(['a1', 'a/2']);
  expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'DELETE').map(([path]) => path))
    .toEqual(['/api/agents/a1', '/api/agents/a%2F2', '/api/agents/a%2F2']);
});

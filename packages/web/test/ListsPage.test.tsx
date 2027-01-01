import { useState } from 'react';
import type { Agent, AgentList } from '@z/shared';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { ListsPage } from '../src/ListsPage';
import { agent } from './fixtures';

const agents = [agent(), agent({ id: 'a2', handle: 'sun', displayName: '向日葵', avatar: '🌻' })];
const list: AgentList = {
  id: 'l1', name: '园艺', description: '花园观察笔记', agentIds: ['a2'], isPinned: false, pinOrder: 0,
  createdAt: '2026-12-19T01:30:00.000Z', updatedAt: '2026-12-19T01:30:00.000Z',
};
const pinned = { ...list, isPinned: true };
const other = { ...pinned, id: 'l2', name: '日报', pinOrder: 3 };

function Page({ initial, listId, people = agents }: { initial: AgentList[]; listId?: string; people?: Agent[] }) {
  const [lists, setLists] = useState(initial);
  return <ListsPage listId={listId} lists={lists} agents={people} onCreate={vi.fn()} onEvent={event => {
    if (event.type === 'lists.updated') setLists(event.data);
  }}><p>筛选后的动态</p></ListsPage>;
}

const group = (name: string) => within(screen.getByRole('navigation', { name: '通讯录分组' })).getByRole('button', { name });
const row = (name: string) => within(screen.getByRole('article', { name }));

function respondWith(lists: AgentList[], result: object = lists[0] ?? { ok: true }) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/lists' && !init?.method) return Response.json(lists);
    return Response.json(result);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

it('starts empty, requires a nonblank name and creates a pinned list with selected agents', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([pinned]);
  render(<Page initial={[]} />);
  expect(screen.getByText(/还没有列表/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: /新建列表/ }));
  const dialog = within(screen.getByRole('dialog', { name: '新建列表' }));
  const name = dialog.getByRole('textbox', { name: '列表名称' });
  expect(name).toBeRequired();
  await user.type(name, '  ');
  expect(dialog.getByRole('button', { name: '创建列表' })).toBeDisabled();
  await user.type(name, '园艺 ');
  await user.type(dialog.getByRole('textbox', { name: '描述' }), '花园观察笔记');
  await user.click(dialog.getByRole('checkbox', { name: /@sun/ }));
  await user.click(dialog.getByRole('checkbox', { name: '置顶到首页顶部' }));
  await user.click(dialog.getByRole('button', { name: '创建列表' }));
  expect(fetch).toHaveBeenCalledWith('/api/lists', expect.objectContaining({ method: 'POST' }));
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({
    name: '园艺', description: '花园观察笔记', agentIds: ['a2'], isPinned: true,
  });
  await user.click(await screen.findByRole('button', { name: '园艺' }));
  expect(screen.getByRole('link', { name: '查看该组动态' })).toHaveAttribute('href', '/lists/l1');
  expect(screen.getByText('花园观察笔记')).toBeVisible();
  expect(screen.getByText('🌻')).toBeVisible();
  expect(screen.getByText('1 位成员')).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('prefills the editor and updates member selection and name without losing the description', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([{ ...list, name: '植物', agentIds: ['a1'] }]);
  render(<Page initial={[list]} />);
  await user.click(group('园艺'));
  await user.click(screen.getByRole('button', { name: '编辑列表' }));
  const dialog = within(screen.getByRole('dialog', { name: '编辑列表' }));
  expect(dialog.getByRole('checkbox', { name: /@sun/ })).toBeChecked();
  expect(dialog.getByRole('button', { name: /保存/ })).toBeDisabled();
  const name = dialog.getByRole('textbox', { name: '列表名称' });
  await user.clear(name);
  await user.type(name, '植物');
  await user.click(dialog.getByRole('checkbox', { name: /@sun/ }));
  await user.click(dialog.getByRole('checkbox', { name: /@ivy/ }));
  await user.click(dialog.getByRole('button', { name: /保存/ }));
  expect(fetch).toHaveBeenCalledWith('/api/lists/l1', expect.objectContaining({ method: 'PATCH' }));
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toMatchObject({ name: '植物', agentIds: ['a1'] });
  expect(await screen.findByRole('heading', { name: '植物' })).toBeVisible();
  expect(screen.getByText('花园观察笔记')).toBeVisible();
});

it('allows cancelling an inline delete confirmation and only deletes after confirmation', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([]);
  render(<Page initial={[list]} />);
  await user.click(group('园艺'));
  const toolbar = within(screen.getByRole('region', { name: '管理分组' }));
  await user.click(toolbar.getByRole('button', { name: '删除' }));
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(fetch).not.toHaveBeenCalled();
  await user.click(toolbar.getByRole('button', { name: '删除' }));
  await user.click(screen.getByRole('button', { name: '确认删除' }));
  expect(fetch).toHaveBeenCalledWith('/api/lists/l1', { method: 'DELETE' });
  expect(await screen.findByText(/还没有列表/)).toBeVisible();
});

it('selects the group from its delete shortcut and lets the user cancel before confirming removal', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([]);
  render(<Page initial={[list]} />);
  await user.click(group('删除分组 园艺'));
  expect(group('园艺')).toHaveAttribute('aria-pressed', 'true');
  const toolbar = within(screen.getByRole('region', { name: '管理分组' }));
  expect(toolbar.getByText('删除这个分组？成员和动态都会保留。')).toBeVisible();
  await user.click(toolbar.getByRole('button', { name: '取消' }));
  expect(toolbar.queryByRole('button', { name: '确认删除' })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  await user.click(group('删除分组 园艺'));
  await user.click(toolbar.getByRole('button', { name: '确认删除' }));
  expect(fetch).toHaveBeenCalledWith('/api/lists/l1', { method: 'DELETE' });
  expect(await screen.findByText(/还没有列表/)).toBeVisible();
  expect(screen.queryByRole('button', { name: '园艺' })).toBeNull();
});

it('returns to the directory only after deletion succeeds on the group detail page', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([]);
  history.replaceState(null, '', '/lists/l1');
  render(<Page initial={[list]} listId="l1" />);
  await user.click(screen.getByRole('button', { name: '删除' }));
  let finish!: (response: Response) => void;
  fetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  await user.click(screen.getByRole('button', { name: '确认删除' }));
  expect(fetch).toHaveBeenCalledWith('/api/lists/l1', { method: 'DELETE' });
  expect(location.pathname).toBe('/lists/l1');
  await act(async () => finish(Response.json({ ok: true })));
  expect(location.pathname).toBe('/lists');
  expect(fetch).toHaveBeenLastCalledWith('/api/lists', {});
});

it('pins and unpins without sending member or metadata changes', async () => {
  const user = userEvent.setup();
  const pin = respondWith([pinned]);
  render(<Page initial={[list]} />);
  await user.click(group('园艺'));
  await user.click(screen.getByRole('button', { name: '置顶' }));
  expect(pin).toHaveBeenCalledWith('/api/lists/l1', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ isPinned: true }),
  }));
  const unpin = respondWith([list]);
  await user.click(await screen.findByRole('button', { name: '取消置顶' }));
  expect(unpin).toHaveBeenCalledWith('/api/lists/l1', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ isPinned: false }),
  }));
  expect(await screen.findByRole('button', { name: '置顶' })).toBeEnabled();
});

it('disables a sixth pin both on the card and in the modal', async () => {
  const user = userEvent.setup();
  const five = Array.from({ length: 5 }, (_, i) => ({ ...pinned, id: 'p' + i, name: '关注' + i, pinOrder: i }));
  render(<Page initial={[...five, list]} />);
  await user.click(group('园艺'));
  expect(screen.getByRole('button', { name: '置顶' })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: /新建列表/ }));
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByRole('checkbox', { name: '置顶到首页顶部' })).toBeDisabled();
  expect(dialog.getByText(/最多置顶 5 个列表/)).toBeVisible();
});

it('explains a disabled pin on the detail page without relying on mouse hover', () => {
  const five = Array.from({ length: 5 }, (_, i) => ({ ...pinned, id: 'p' + i, pinOrder: i }));
  render(<Page initial={[...five, list]} listId={list.id} />);
  expect(screen.getByRole('button', { name: '置顶' })).toBeDisabled();
  expect(screen.getByText(/最多置顶 5 个列表/)).toBeVisible();
});

it('shows a 409 pin conflict from another session and keeps the editor open', async () => {
  const user = userEvent.setup();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: '最多置顶 5 个列表' }, { status: 409 })));
  render(<Page initial={[list]} />);
  await user.click(group('园艺'));
  await user.click(screen.getByRole('button', { name: '编辑列表' }));
  await user.click(screen.getByRole('checkbox', { name: '置顶到首页顶部' }));
  await user.click(screen.getByRole('button', { name: /保存/ }));
  expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('最多置顶 5 个列表');
  expect(screen.getByRole('textbox', { name: '列表名称' })).toHaveValue('园艺');
});

it.each(['上移', '下移'])('persists both sides of a pinned reorder with %s and disables boundary controls', async action => {
  const user = userEvent.setup();
  const fetch = respondWith([{ ...other, pinOrder: 0 }, { ...pinned, pinOrder: 1 }]);
  render(<Page initial={[pinned, other]} />);
  await user.click(group('园艺'));
  expect(screen.getByRole('button', { name: '上移' })).toBeDisabled();
  await user.click(group('日报'));
  expect(screen.getByRole('button', { name: '下移' })).toBeDisabled();
  if (action === '下移') await user.click(group('园艺'));
  await user.click(screen.getByRole('button', { name: action }));
  expect(fetch).toHaveBeenCalledWith('/api/lists/l2', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ pinOrder: 0 }),
  }));
  expect(fetch).toHaveBeenCalledWith('/api/lists/l1', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ pinOrder: 1 }),
  }));
  expect(group('日报')).toAppearBefore(group('园艺'));
});

it('resyncs with the server if an adjacent list disappears during a reorder', async () => {
  const user = userEvent.setup();
  const moved = { ...other, pinOrder: 0 };
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json(moved))
    .mockResolvedValueOnce(Response.json({ error: '列表不存在' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json([moved])));
  render(<Page initial={[pinned, other]} />);
  await user.click(group('日报'));
  await user.click(screen.getByRole('button', { name: '上移' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('列表不存在');
  expect(screen.queryByRole('button', { name: '园艺' })).toBeNull();
  expect(screen.getByRole('button', { name: '下移' })).toBeDisabled();
});

it('ignores a late list snapshot after navigating away', async () => {
  const user = userEvent.setup();
  let respond!: (response: Response) => void;
  const snapshot = new Promise<Response>(resolve => { respond = resolve; });
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(pinned)).mockReturnValueOnce(snapshot);
  vi.stubGlobal('fetch', fetch);
  const onEvent = vi.fn();
  const { unmount } = render(<ListsPage agents={agents} lists={[list]} onCreate={vi.fn()} onEvent={onEvent} />);
  await user.click(group('园艺'));
  await user.click(screen.getByRole('button', { name: '置顶' }));
  expect(fetch).toHaveBeenCalledTimes(2);
  unmount();
  await act(async () => { respond(Response.json([pinned])); });
  expect(onEvent).not.toHaveBeenCalled();
});

it('keeps metadata from a concurrent update when saving a different field', async () => {
  const user = userEvent.setup();
  const props = { agents, onCreate: vi.fn(), onEvent: vi.fn() };
  const fetch = respondWith([{ ...list, name: '植物', description: '同步的描述' }]);
  const { rerender } = render(<ListsPage {...props} lists={[list]} />);
  await user.click(group('园艺'));
  await user.click(screen.getByRole('button', { name: '编辑列表' }));
  const name = screen.getByRole('textbox', { name: '列表名称' });
  await user.clear(name);
  await user.type(name, '植物');
  rerender(<ListsPage {...props} lists={[{ ...list, description: '同步的描述' }]} />);
  expect(screen.getByRole('textbox', { name: '描述' })).toHaveValue('同步的描述');
  await user.click(screen.getByRole('button', { name: /保存/ }));
  expect(fetch).toHaveBeenCalledWith('/api/lists/l1', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ name: '植物' }),
  }));
});

it('shows members, edit and pin controls and prioritizes member mentions on the detail page', async () => {
  const user = userEvent.setup();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ agentId: 'a2', syntax: 'dollar', skills: [] })));
  render(<Page initial={[other, list]} listId="l1" />);
  expect(screen.getByRole('link', { name: /返回/ })).toHaveAttribute('href', '/lists');
  expect(screen.getByRole('heading', { name: '园艺' })).toBeVisible();
  expect(screen.getByRole('link', { name: /向日葵/ })).toHaveAttribute('href', '/agents/a2');
  expect(screen.getByRole('button', { name: '置顶' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '编辑' })).toBeEnabled();
  expect(screen.getByText('筛选后的动态')).toBeVisible();
  await user.type(screen.getByRole('textbox'), '@');
  const options = screen.getAllByRole('option');
  expect(options[0]).toHaveAccessibleName(/园艺.*1 位 Agent/);
  expect(options[1]).toHaveAccessibleName(/日报/);
  expect(options[2]).toHaveAccessibleName(/@sun/);
  expect(options[3]).toHaveAccessibleName(/@ivy/);
  await user.keyboard('{Enter}');
  expect(screen.getByRole('textbox')).toHaveValue('@sun ');
});

it('replaces a deleted detail page with a way back instead of retaining its feed or composer', () => {
  const props = { agents, onCreate: vi.fn(), onEvent: vi.fn(), listId: 'l1' };
  const { rerender } = render(<ListsPage {...props} lists={[list]}>旧动态</ListsPage>);
  rerender(<ListsPage {...props} lists={[]}>旧动态</ListsPage>);
  expect(screen.getByText(/列表不存在|列表已删除/)).toBeVisible();
  expect(screen.getByRole('link', { name: /返回/ })).toHaveAttribute('href', '/lists');
  expect(screen.queryByText('旧动态')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
});

const people = [
  agent({ isPinned: true, handleAliases: ['leaf'], bio: '记录生长', workspacePath: 'E:/notes',
    adapterConfig: { model: 'mini' }, updatedAt: '2026-12-20T00:00:00Z', worktreeEnabled: true }),
  agent({ ...agents[1], adapterType: 'claude_code', adapterConfig: { model: 'sonnet' }, lifecycleStatus: 'muted',
    autonomous: { ...agent().autonomous, enabled: true }, cronEnabled: true, createdAt: '2026-12-19T03:00:00Z' }),
  agent({ id: 'a3', handle: 'aloe', displayName: '芦荟', lifecycleStatus: 'archived', isPinned: true,
    updatedAt: '2026-12-19T05:00:00Z' }),
];
const names = () => screen.getAllByRole('article').map(element => element.getAttribute('aria-label'));

it('filters the directory by system groups and custom membership, including archived and ungrouped agents', async () => {
  const user = userEvent.setup();
  const onCreate = vi.fn();
  render(<ListsPage agents={people} lists={[list]} onCreate={onCreate} onEvent={vi.fn()} />);
  expect(group('全部 Agent')).toHaveTextContent('3');
  expect(group('星标常用')).toHaveTextContent('1');
  expect(group('未分组')).toHaveTextContent('2');
  expect(group('已归档')).toHaveTextContent('1');
  expect(names()).toEqual(['常春藤', '芦荟', '向日葵']);
  for (const [name, expected] of [
    ['星标常用', ['常春藤']], ['已归档', ['芦荟']], ['静音', ['向日葵']], ['活跃', ['常春藤']],
    ['未分组', ['常春藤', '芦荟']], ['园艺', ['向日葵']],
  ] as const) {
    await user.click(group(name));
    expect(names()).toEqual(expected);
  }
  expect(screen.getByRole('link', { name: '查看该组动态' })).toHaveAttribute('href', '/lists/l1');
  await user.click(screen.getByRole('button', { name: '新建 Agent' }));
  expect(onCreate).toHaveBeenCalledOnce();
  await user.click(screen.getByRole('button', { name: '添加成员' }));
  expect(screen.getByRole('checkbox', { name: /@ivy/ })).toBeEnabled();
  expect(screen.getByRole('checkbox', { name: /@sun/ })).toBeChecked();
});

it('searches names, handles, aliases, bios, paths and models and combines provider and capability filters', async () => {
  const user = userEvent.setup();
  render(<Page initial={[list]} people={people} />);
  const search = screen.getByRole('searchbox', { name: '搜索 Agent' });
  for (const value of ['常春', '@IVY', '@leaf', '生长', 'e:/NOTES', 'Mini']) {
    fireEvent.change(search, { target: { value } });
    expect(names()).toEqual(['常春藤']);
  }
  await user.clear(search);
  await user.click(screen.getByRole('button', { name: 'Claude Code' }));
  expect(names()).toEqual(['向日葵']);
  expect(row('向日葵').getByText('Claude Code · sonnet')).toBeVisible();
  await user.click(screen.getByRole('button', { name: '自主' }));
  await user.click(screen.getByRole('button', { name: '定时' }));
  await user.click(screen.getByRole('button', { name: '全部工具' }));
  expect(names()).toEqual(['向日葵']);
  await user.click(screen.getByRole('button', { name: 'Worktree' }));
  expect(screen.queryByRole('article')).toBeNull();
  await user.click(screen.getByRole('button', { name: '自主' }));
  await user.click(screen.getByRole('button', { name: '定时' }));
  expect(names()).toEqual(['常春藤']);
  expect(row('常春藤').getByTitle('E:/notes')).toBeVisible();
});

it('orders results by last update, creation time, or Chinese display name', async () => {
  const user = userEvent.setup();
  const directory = people.map(a => a.id === 'a3' ? { ...a, displayName: '白杨' } : a);
  render(<Page initial={[]} people={directory} />);
  const sort = screen.getByRole('combobox', { name: '排序' });
  expect(names()).toEqual(['常春藤', '白杨', '向日葵']);
  await user.selectOptions(sort, '创建时间');
  expect(names()).toEqual(['向日葵', '常春藤', '白杨']);
  await user.selectOptions(sort, '名称');
  expect(names()).toEqual(['白杨', '常春藤', '向日葵']);
});

it('sends inline pin, group and lifecycle changes and exposes profile and chat links', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([], { ok: true });
  render(<Page initial={[list]} />);
  const ivy = row('常春藤');
  expect(ivy.getByRole('link', { name: '常春藤' })).toHaveAttribute('href', '/agents/a1');
  expect(ivy.getByRole('link', { name: '私聊' })).toHaveAttribute('href', '/chat/a1');
  await user.click(ivy.getByRole('button', { name: '星标置顶' }));
  await user.click(ivy.getByRole('button', { name: '分组' }));
  await user.click(ivy.getByText('园艺'));
  await user.keyboard('{Escape}');
  expect(ivy.queryByRole('checkbox', { name: '园艺' })).toBeNull();
  await user.selectOptions(ivy.getByRole('combobox', { name: '生命周期' }), '静音');
  await user.click(row('向日葵').getByRole('button', { name: '分组' }));
  await user.click(row('向日葵').getByRole('checkbox', { name: '园艺' }));
  expect(fetch.mock.calls.map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body))])).toEqual([
    ['/api/agents/batch', 'POST', { action: 'pin', agentIds: ['a1'], isPinned: true }],
    ['/api/agents/batch', 'POST', { action: 'addToList', agentIds: ['a1'], listId: 'l1' }],
    ['/api/agents/batch', 'POST', { action: 'lifecycle', agentIds: ['a1'], status: 'muted' }],
    ['/api/agents/batch', 'POST', { action: 'removeFromList', agentIds: ['a2'], listId: 'l1' }],
  ]);
});

it('applies batch actions only to selected visible agents and supports removing from the current group', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([], { ok: true });
  render(<Page initial={[list]} />);
  await user.click(screen.getByRole('button', { name: '批量管理' }));
  await user.click(row('常春藤').getByRole('checkbox'));
  expect(screen.getByText('已选 1 位')).toBeVisible();
  await user.click(screen.getByRole('button', { name: '全选' }));
  expect(screen.getByText('已选 2 位')).toBeVisible();
  for (const name of ['批量归档', '批量恢复活跃', '批量静音', '批量星标']) {
    await user.click(screen.getByRole('button', { name }));
  }
  await user.selectOptions(screen.getByRole('combobox', { name: '加入分组' }), '园艺');
  await user.click(screen.getByRole('button', { name: '取消全选' }));
  expect(screen.queryByRole('button', { name: '批量删除' })).toBeNull();
  await user.click(group('园艺'));
  await user.click(row('向日葵').getByRole('checkbox'));
  await user.click(screen.getByRole('button', { name: '移出本组' }));
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { action: 'lifecycle', agentIds: ['a1', 'a2'], status: 'archived' },
    { action: 'lifecycle', agentIds: ['a1', 'a2'], status: 'active' },
    { action: 'lifecycle', agentIds: ['a1', 'a2'], status: 'muted' },
    { action: 'pin', agentIds: ['a1', 'a2'], isPinned: true },
    { action: 'addToList', agentIds: ['a1', 'a2'], listId: 'l1' },
    { action: 'removeFromList', agentIds: ['a2'], listId: 'l1' },
  ]);
});

it('retains the selection on a batch error and previews only selected agents before deletion', async () => {
  const user = userEvent.setup();
  const fetch = vi.fn(async (url: string) => url === '/api/agents/batch'
    ? Response.json({ error: '暂时不能归档' }, { status: 409 })
    : Response.json({ error: '预览失败' }, { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  render(<Page initial={[]} people={people} />);
  await user.click(screen.getByRole('button', { name: '批量管理' }));
  await user.click(row('常春藤').getByRole('checkbox'));
  await user.click(row('向日葵').getByRole('checkbox'));
  await user.click(screen.getByRole('button', { name: '批量归档' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('暂时不能归档');
  await user.click(screen.getByRole('button', { name: '批量删除' }));
  expect(screen.getByRole('dialog')).toBeVisible();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/agents/batch', '/api/agents/a1/delete-preview', '/api/agents/a2/delete-preview',
  ]);
});

it('adds only newly picked members even when the group changes while the picker is open', async () => {
  const user = userEvent.setup();
  const props = { agents: people, onCreate: vi.fn(), onEvent: vi.fn() };
  const { rerender } = render(<ListsPage {...props} lists={[list]} />);
  await user.click(group('园艺'));
  await user.click(screen.getByRole('button', { name: '添加成员' }));
  const dialog = within(screen.getByRole('dialog'));
  const save = dialog.getByRole('button', { name: '添加成员' });
  expect(save).toBeDisabled();
  await user.click(dialog.getByRole('checkbox', { name: /@ivy/ }));
  const concurrent = { ...list, agentIds: ['a3'] };
  rerender(<ListsPage {...props} lists={[concurrent]} />);
  expect(dialog.getByRole('checkbox', { name: /@aloe/ })).toBeChecked();
  expect(dialog.getByRole('checkbox', { name: /@sun/ })).not.toBeChecked();
  const fetch = respondWith([{ ...list, agentIds: ['a3', 'a1'] }], { ok: true });
  await user.click(save);
  expect(fetch).toHaveBeenCalledWith('/api/agents/batch', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ action: 'addToList', agentIds: ['a1'], listId: 'l1' }),
  }));
  expect(props.onEvent).toHaveBeenCalledWith({ type: 'lists.updated', data: [{ ...list, agentIds: ['a3', 'a1'] }] });
});

it('ignores a stale batch response when the target has since been deleted', async () => {
  const user = userEvent.setup();
  let finish!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { finish = resolve; })));
  const props = { onCreate: vi.fn(), onEvent: vi.fn() };
  const { rerender } = render(<ListsPage {...props} agents={agents} lists={[list]} />);
  await user.click(row('向日葵').getByRole('button', { name: '星标置顶' }));
  rerender(<ListsPage {...props} agents={agents.slice(0, 1)} lists={[{ ...list, agentIds: [] }]} />);
  await act(async () => finish(Response.json({ agents: [{ ...agents[1], isPinned: true }], lists: [list] })));
  expect(props.onEvent).not.toHaveBeenCalled();
});

it('updates shortcuts and group membership from successful writes without waiting for the event stream', async () => {
  const user = userEvent.setup();
  const onEvent = vi.fn();
  respondWith([], { ok: true });
  render(<ListsPage onCreate={vi.fn()} onEvent={onEvent} agents={agents} lists={[list]} />);
  await user.click(row('常春藤').getByRole('button', { name: '星标置顶' }));
  expect(onEvent).toHaveBeenCalledWith({ type: 'agent.updated', data: { ...agents[0], isPinned: true } });
  await user.click(row('常春藤').getByRole('button', { name: '分组' }));
  await user.click(row('常春藤').getByRole('checkbox', { name: '园艺' }));
  expect(onEvent).toHaveBeenCalledWith({ type: 'lists.updated', data: [{ ...list, agentIds: ['a2', 'a1'] }] });
});

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AgentList, NativeSkillCatalog } from '@z/shared';
import { beforeEach, expect, it, vi } from 'vitest';
import { PostComposer } from '../src/PostComposer';
import { agent, makePost, skill } from './fixtures';

const agents = [agent(), agent({ id: 'a2', handle: '晨报', displayName: '小报', lifecycleStatus: 'muted' }),
  agent({ id: 'a3', handle: 'old', displayName: '旧助手', lifecycleStatus: 'archived' })];

const team: AgentList = {
  id: 'l1', name: 'Dev Team-A', description: '', agentIds: ['a2', 'a3', 'missing', 'a2', 'a1'], isPinned: false, pinOrder: 0,
  createdAt: '2026-12-19T01:30:00.000Z', updatedAt: '2026-12-19T01:30:00.000Z',
};
const garden = { ...team, id: 'l2', name: '园艺', agentIds: ['a1'] };

const nativeAgents = [
  agent({ handleAliases: ['原名'] }),
  agent({ ...agents[1], adapterType: 'claude_code' }),
  agent({ ...agents[2], handleAliases: ['已归档'] }),
];
const codex: NativeSkillCatalog = {
  agentId: 'a1', providerId: 'codex', syntax: 'dollar', skills: [
    { command: 'guide', name: '操作指南', description: '查看使用说明', source: 'plugin', plugin: 'handbook' },
    { command: 'lint', name: '静态检查', description: '检查项目', source: 'project' },
  ],
};
const claude: NativeSkillCatalog = {
  agentId: 'a2', providerId: 'claude_code', syntax: 'slash', skills: [
    { command: 'GUIDE', name: '指南', description: '查看文档', source: 'runtime' },
    { command: 'brief', name: '简报', description: '汇总今日新闻', source: 'user' },
  ],
};

function mockCatalogs(...catalogs: NativeSkillCatalog[]) {
  const fetch = vi.fn(async (path: string, options: RequestInit = {}) => {
    const agentId = path.match(/^\/api\/agents\/([^/]+)\/native-skills$/)?.[1];
    if (!agentId || (options.method ?? 'GET') !== 'GET') throw new Error('Unexpected request: ' + path);
    return Response.json(catalogs.find(c => c.agentId === agentId) ?? { agentId, syntax: 'slash', skills: [] });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

beforeEach(() => { mockCatalogs(); });

it('keeps private memos free of native skill requests while offering local skills', async () => {
  const user = userEvent.setup();
  render(<PostComposer agents={nativeAgents} skills={[skill]} onEvent={vi.fn()} />);
  await user.type(screen.getByRole('textbox'), '备忘 `@ivy` /');
  expect(screen.getByRole('option')).toHaveAccessibleName(/\/review/);
  expect(screen.getByText('仅私密备忘')).toBeVisible();
  expect(fetch).not.toHaveBeenCalled();
});

it('does not load native skills for an archived alias or fall back to the reply target', async () => {
  const user = userEvent.setup();
  render(<PostComposer agents={nativeAgents} postId="p1" replyTo="ivy" initialBody="@已归档 " onEvent={vi.fn()} />);
  await user.type(screen.getByRole('textbox'), '/');
  expect(screen.getByText('仅评论')).toBeVisible();
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it('loads a mentioned agent’s native skills by ID and shows the canonical recipient after selection', async () => {
  const user = userEvent.setup();
  const fetch = mockCatalogs(codex);
  render(<PostComposer agents={nativeAgents} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, '@原名 /gu');
  const option = await screen.findByRole('option', { name: /\/guide/ });
  expect(option).toHaveAccessibleName(/handbook/);
  expect(option).toHaveAccessibleName(/查看使用说明/);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/agents/a1/native-skills']);
  await user.click(option);
  expect(input).toHaveValue('@原名 /guide ');
  expect(screen.getByText(/@ivy.*原生技能 \/guide/)).toBeVisible();
});

it('preserves the dollar trigger for a native skill selected with the keyboard', async () => {
  const user = userEvent.setup();
  mockCatalogs(codex);
  render(<PostComposer agents={nativeAgents} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, '@ivy $gu');
  await screen.findByRole('option', { name: /guide/, selected: true });
  await user.keyboard('{Enter}');
  expect(input).toHaveValue('@ivy $guide ');
  expect(screen.getByText(/@ivy.*原生技能 \/guide/)).toBeVisible();
});

it('offers the implicit reply target’s native skills and identifies that recipient after selection', async () => {
  const user = userEvent.setup();
  const fetch = mockCatalogs(claude);
  render(<PostComposer agents={nativeAgents} postId="p1" replyTo="晨报" onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, '/br');
  await user.click(await screen.findByRole('option', { name: /\/brief/ }));
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/agents/a2/native-skills']);
  expect(input).toHaveValue('/brief ');
  expect(screen.getByText(/@晨报.*原生技能 \/brief/)).toBeVisible();
});

it('replaces the implicit reply catalog when another agent is explicitly mentioned', async () => {
  const user = userEvent.setup();
  mockCatalogs(codex, claude);
  render(<PostComposer agents={nativeAgents} postId="p1" replyTo="晨报" onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, '/');
  expect(await screen.findByRole('option', { name: /\/brief/ })).toBeVisible();
  await user.clear(input);
  await user.type(input, '@ivy /');
  expect(await screen.findByRole('option', { name: /\/lint/ })).toBeVisible();
  expect(screen.queryByRole('option', { name: /\/brief/ })).toBeNull();
  expect(screen.getByText('将通知 @ivy')).toBeVisible();
});

it('merges commands from different tools case-insensitively and keeps each unique command', async () => {
  const user = userEvent.setup();
  const fetch = mockCatalogs(codex, claude);
  render(<PostComposer agents={nativeAgents} onEvent={vi.fn()} />);
  await user.type(screen.getByRole('textbox'), '@ivy @原名 @晨报 /');
  expect(await screen.findByRole('option', { name: /\/lint/ })).toBeVisible();
  expect(await screen.findByRole('option', { name: /\/brief/ })).toBeVisible();
  expect(screen.getAllByRole('option', { name: /\/guide/i })).toHaveLength(1);
  expect(fetch.mock.calls.map(([path]) => path).sort()).toEqual(['/api/agents/a1/native-skills', '/api/agents/a2/native-skills']);
});

it('uses the eligible provider’s metadata for dollar completion and previews native calls per recipient', async () => {
  const user = userEvent.setup();
  mockCatalogs(claude, codex);
  const agents = nativeAgents.map(a => a.id === 'a2' ? { ...a, skillIds: [skill.id] } : a);
  render(<PostComposer agents={agents} skills={[{ ...skill, slug: 'guide' }]} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, '@晨报 @ivy $handbook');
  const option = await screen.findByRole('option', { name: /handbook/ });
  expect(option).toHaveTextContent('查看使用说明');
  await user.keyboard('{Enter}');
  expect(input).toHaveValue('@晨报 @ivy $guide ');
  await user.keyboard('/brief ');
  const status = screen.getByText(/将通知 @晨报、@ivy .*原生技能/);
  expect(status).toHaveTextContent('/guide（@ivy）');
  expect(status).toHaveTextContent('/brief（@晨报）');
});

it('keeps refresh reachable inside the Atline menu when the addressed agent initially has no native skills', async () => {
  const user = userEvent.setup();
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ...codex, skills: [] }))
    .mockResolvedValueOnce(Response.json(codex));
  vi.stubGlobal('fetch', request);
  render(<PostComposer agents={nativeAgents} skills={[skill]} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, '@ivy /');
  expect(screen.queryByText('工具原生技能')).toBeNull();
  const refresh = screen.getByRole('button', { name: '刷新原生技能' });
  expect(screen.getByRole('listbox')).toContainElement(refresh);
  await user.click(refresh);
  expect(input).toHaveFocus();
  expect(await screen.findByRole('option', { name: /\/guide/ })).toBeVisible();
});

function renderComment() {
  const user = userEvent.setup();
  const comment = { ...makePost(), id: 'c1', postId: 'p1', body: '收到', runId: null, isHidden: false, parentCommentId: null };
  const request = vi.fn(async (path: string) => {
    const agentId = path.match(/^\/api\/agents\/([^/]+)\/native-skills$/)?.[1];
    return Response.json(agentId ? { agentId, syntax: 'dollar', skills: [] } : comment);
  });
  vi.stubGlobal('fetch', request);
  render(<PostComposer agents={agents} lists={[team]} skills={[skill]} postId="p1" onEvent={vi.fn()} />);
  return { user, request, input: screen.getByRole('textbox', { name: '写评论' }) };
}

it('sends a comment once on Enter and clears the draft', async () => {
  const { user, request, input } = renderComment();
  await user.type(input, '收到{Enter}');
  expect(request).toHaveBeenCalledExactlyOnceWith('/api/posts/p1/comments', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ body: '收到', attachmentIds: [] }),
  }));
  expect(input).toHaveValue('');
  expect(input).toHaveAttribute('placeholder', '写下评论，Enter 发送，Shift + Enter 换行…');
});

it.each(['第一行', '/re'])('inserts a newline after "%s" on Shift+Enter without sending a comment', async draft => {
  const { user, request, input } = renderComment();
  await user.type(input, draft);
  await user.keyboard('{Shift>}{Enter}{/Shift}第二行');
  expect(input).toHaveValue(draft + '\n第二行');
  expect(request).not.toHaveBeenCalled();
});

it.each([
  ['@iv', '@ivy '],
  ['@team-a', '@晨报 @ivy '],
  ['/re', '/review '],
])('completes the "%s" suggestion on Enter without sending a comment', async (query, completion) => {
  const { user, request, input } = renderComment();
  await user.type(input, query);
  expect(screen.getByRole('listbox')).toBeVisible();
  await user.keyboard('{Enter}');
  expect(input).toHaveValue(completion);
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(request).not.toHaveBeenCalledWith('/api/posts/p1/comments', expect.anything());
});

it.each([{ isComposing: true }, { keyCode: 229 }, { repeat: true }])(
  'keeps the comment draft without sending on Enter with %o', async flags => {
    const { user, request, input } = renderComment();
    await user.type(input, '草稿');
    fireEvent.keyDown(input, { key: 'Enter', ...flags });
    expect(input).toHaveValue('草稿');
    expect(request).not.toHaveBeenCalled();
  },
);

it.each(['Control', 'Meta'])('keeps plain Enter as a newline and publishes a post on %s+Enter', async modifier => {
  const user = userEvent.setup();
  const request = vi.fn(async () => Response.json(makePost({ body: '第一行\n第二行' })));
  vi.stubGlobal('fetch', request);
  render(<PostComposer agents={agents} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox', { name: '写动态' });
  await user.type(input, '第一行{Enter}第二行');
  expect(input).toHaveValue('第一行\n第二行');
  expect(request).not.toHaveBeenCalled();
  await user.keyboard(`{${modifier}>}{Enter}{/${modifier}}`);
  expect(request).toHaveBeenCalledExactlyOnceWith('/api/posts', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ body: '第一行\n第二行', attachmentIds: [] }),
  }));
});

it('selects a skill by keyboard alongside a mention and updates the live recipient line', async () => {
  const user = userEvent.setup();
  const second = { ...skill, id: 's2', name: '写周报', slug: 'weekly-report', sourceMissing: true };
  render(<PostComposer agents={agents} skills={[skill, second]} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, '@ivy /');
  const list = screen.getByRole('listbox', { name: '选择要调用的技能包' });
  expect(input).toHaveAttribute('aria-controls', list.id);
  expect(screen.getByRole('option', { selected: true })).toHaveAccessibleName(/代码审查.*\/review/);
  await user.keyboard('{ArrowDown}');
  const selected = screen.getByRole('option', { selected: true });
  expect(selected).toHaveAccessibleName(/写周报.*文件缺失/);
  expect(input).toHaveAttribute('aria-activedescendant', selected.id);
  await user.keyboard('{Enter}');
  expect(input).toHaveValue('@ivy /weekly-report ');
  expect(input).not.toHaveAttribute('aria-controls');
  expect(input).not.toHaveAttribute('aria-activedescendant');
  expect(screen.getByText('将通知 @ivy · 技能 /weekly-report')).toBeVisible();
});

it('keeps an exact slug ahead of longer substring matches when pressing Enter', async () => {
  const user = userEvent.setup();
  const other = { ...skill, id: 's2', name: '进阶审查', slug: 'code-review' };
  render(<PostComposer agents={agents} skills={[other, skill]} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, '/REVIEW');
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('/review');
  await user.keyboard('{Enter}');
  expect(input).toHaveValue('/review ');
});

it('does not promise a skill run for a comment without an Agent recipient', async () => {
  const user = userEvent.setup();
  render(<PostComposer agents={agents} skills={[skill]} postId="mine" onEvent={vi.fn()} />);
  await user.type(screen.getByRole('textbox'), '/review ');
  expect(screen.getByText('仅评论 · 技能 /review')).toBeVisible();
});

it('opens the skill picker at the selection and completes a comment by description or name', async () => {
  const user = userEvent.setup();
  render(<PostComposer agents={agents} skills={[skill]} onEvent={vi.fn()} postId="p1" replyTo="ivy" />);
  const input = screen.getByRole<HTMLTextAreaElement>('textbox');
  await user.type(input, 'ABC后文');
  input.setSelectionRange(3, 3);
  await user.click(screen.getByRole('button', { name: '调用技能包' }));
  expect(input).toHaveValue('ABC /后文');
  expect(input).toHaveFocus();
  await user.keyboard('变更');
  expect(screen.getByRole('option')).toHaveAccessibleName(/检查代码变更/);
  await user.keyboard('{Backspace}{Backspace}审查');
  await user.click(screen.getByRole('option'));
  expect(input).toHaveValue('ABC /review 后文');
  expect(input.selectionStart).toBe('ABC /review '.length);
  expect(screen.getByText('将调用 /review')).toBeVisible();
});

it('ignores slashes in URLs, paths and code, including after a real invocation', async () => {
  const user = userEvent.setup();
  render(<PostComposer agents={agents} skills={[skill]} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  for (const value of ['https://z.test/review', 'bin/review', '`/review', '~~~js\n/review']) {
    fireEvent.change(input, { target: { value } });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByText('仅私密备忘')).toBeVisible();
  }
  await user.clear(input);
  await user.type(input, '/REV');
  expect(screen.getByRole('option')).toHaveAccessibleName(/\/review/);
  await user.keyboard('{Enter}/REVIEW /x `/');
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(screen.getByText('仅私密备忘 · 技能 /review')).toBeVisible();
});

it('counts aliases once, suggests only the current handle and respects explicit mentions in replies', async () => {
  const user = userEvent.setup();
  const renamed = agent({ handleAliases: ['原名', '更早'] });
  const archived = agent({ ...agents[2], handleAliases: ['已归档'] });
  render(<PostComposer agents={[renamed, agents[1]!, archived]} postId="p1" replyTo="晨报" onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  expect(screen.getByText('将通知 @晨报')).toBeVisible();
  await user.type(input, '@原名');
  expect(screen.getByText('将通知 @ivy')).toBeVisible();
  expect(screen.getByRole('option')).toHaveAccessibleName(/@ivy/);
  await user.keyboard('{Enter}');
  expect(input).toHaveValue('@ivy ');
  await user.type(input, '@原名 @更早 @晨报 ');
  expect(screen.getByText('将通知 @ivy、@晨报')).toBeVisible();
  await user.clear(input);
  await user.type(input, '@已归档');
  expect(screen.getByText('仅评论')).toBeVisible();
  expect(screen.queryByRole('option')).toBeNull();
});

it('shows only lists with available members above individual agent suggestions', async () => {
  const user = userEvent.setup();
  const lists = [
    team,
    garden,
    { ...team, id: 'l3', name: '空列表', agentIds: [] },
    { ...team, id: 'l4', name: '已归档', agentIds: ['a3'] },
  ];
  render(<PostComposer agents={agents} lists={lists} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, '@');
  const options = screen.getAllByRole('option');
  expect(options).toHaveLength(4);
  expect(options[0]).toHaveAccessibleName(/Dev Team-A.*2 位 Agent/);
  expect(options[1]).toHaveAccessibleName(/园艺.*1 位 Agent/);
  expect(options[2]).toHaveAccessibleName(/@ivy/);
  expect(options[3]).toHaveAccessibleName(/@晨报/);
  expect(screen.getByText('列表')).toBeVisible();
  expect(screen.getByText('Agent')).toBeVisible();
  expect(screen.getByTitle('Dev Team-A：小报、常春藤')).toBeVisible();
  await user.keyboard('iv');
  expect(screen.getByRole('option')).toHaveAccessibleName(/@ivy/);
  expect(screen.queryByText('列表')).toBeNull();
  expect(screen.queryByText('Agent')).toBeNull();
});

it('mentions just the clicked member of a hovered list in a comment', async () => {
  const { user, input } = renderComment();
  await user.type(input, '@');
  const options = screen.getAllByRole('option');
  const list = screen.getByRole('option', { name: /Dev Team-A/ });
  fireEvent.mouseEnter(list);
  const menu = screen.getByRole('menu', { name: 'Dev Team-A 成员' });
  const members = within(menu).getAllByRole('menuitem');
  expect(members).toHaveLength(2);
  expect(members[0]).toHaveAccessibleName(/小报.*@晨报/);
  expect(members[1]).toHaveAccessibleName(/常春藤.*@ivy/);
  expect(screen.getAllByRole('option')).toHaveLength(options.length);
  fireEvent.mouseOut(list, { relatedTarget: members[1] });
  await user.click(members[1]!);
  expect(input).toHaveValue('@ivy ');
  expect(input).toHaveFocus();
  expect(screen.queryByRole('menu')).toBeNull();
});

it('switches and closes hovered member menus while a list click still mentions all missing members', async () => {
  const user = userEvent.setup();
  render(<PostComposer agents={agents} lists={[team, garden]} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox', { name: '写动态' });
  await user.type(input, '@ivy @');
  const teamOption = screen.getByRole('option', { name: /Dev Team-A/ });
  const gardenOption = screen.getByRole('option', { name: /园艺/ });
  fireEvent.mouseEnter(teamOption);
  expect(screen.getAllByRole('menuitem')).toHaveLength(2);
  fireEvent.mouseOut(teamOption, { relatedTarget: gardenOption });
  const menu = screen.getByRole('menu', { name: '园艺 成员' });
  expect(within(menu).getByRole('menuitem')).toHaveAccessibleName(/@ivy/);
  fireEvent.mouseOut(gardenOption, { relatedTarget: screen.getByRole('option', { name: /@晨报/ }) });
  expect(screen.queryByRole('menu')).toBeNull();
  await user.hover(teamOption);
  expect(screen.getByRole('menu')).toBeVisible();
  await user.hover(input);
  expect(screen.queryByRole('menu')).toBeNull();
  await user.click(teamOption);
  expect(input).toHaveValue('@ivy @晨报 ');
});

it('cycles through list members by keyboard, returns to the list and mentions one member on Enter', async () => {
  const { user, input } = renderComment();
  await user.type(input, '@');
  const list = screen.getByRole('option', { name: /Dev Team-A/, selected: true });
  await user.keyboard('{ArrowRight}');
  const first = screen.getByRole('menuitem', { name: /@晨报/ });
  const second = screen.getByRole('menuitem', { name: /@ivy/ });
  expect(first).toHaveAttribute('data-active', 'true');
  await user.keyboard('{ArrowDown}');
  expect(second).toHaveAttribute('data-active', 'true');
  expect(first).not.toHaveAttribute('data-active');
  await user.keyboard('{ArrowDown}');
  expect(first).toHaveAttribute('data-active', 'true');
  await user.keyboard('{ArrowUp}');
  expect(second).toHaveAttribute('data-active', 'true');
  expect(input).toHaveAttribute('aria-activedescendant', list.id);
  await user.keyboard('{ArrowLeft}');
  expect(screen.queryByRole('menu')).toBeNull();
  expect(screen.getByRole('option', { selected: true })).toBe(list);
  await user.keyboard('{ArrowRight}{ArrowDown}{Enter}');
  expect(input).toHaveValue('@ivy ');
  expect(screen.queryByRole('menu')).toBeNull();
});

it('matches compact hyphenated list names outside emails and inserts each active member in list order', async () => {
  const user = userEvent.setup();
  render(<PostComposer agents={agents} lists={[team, garden]} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, 'me@devteam-a');
  expect(screen.queryByRole('listbox')).toBeNull();
  await user.clear(input);
  await user.type(input, '@devteam-a');
  expect(screen.getByRole('option')).toHaveAccessibleName(/Dev Team-A/);
  expect(screen.queryByText('Agent')).toBeNull();
  await user.click(screen.getByRole('option'));
  expect(input).toHaveValue('@晨报 @ivy ');
  expect(screen.getByText('将通知 @晨报、@ivy')).toBeVisible();
});

it('prioritizes the active list and navigates between lists and individual agents', async () => {
  const user = userEvent.setup();
  render(<PostComposer agents={agents} lists={[team, garden]} priorityListId={garden.id} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, '@');
  expect(screen.getByRole('option', { selected: true })).toHaveAccessibleName(/园艺/);
  await user.keyboard('{ArrowDown}{ArrowDown}');
  const selected = screen.getByRole('option', { selected: true });
  expect(selected).toHaveAccessibleName(/@ivy/);
  expect(input).toHaveAttribute('aria-activedescendant', selected.id);
  await user.keyboard('{ArrowUp}{Enter}');
  expect(input).toHaveValue('@晨报 @ivy ');
});

it.each([
  ['@原名 ', '后文', '@原名 @晨报 后文'],
  ['@ivy ', '后文 @晨报', '@ivy 后文 @晨报'],
])('expands only missing members between "%s" and "%s"', async (before, after, expected) => {
  const user = userEvent.setup();
  render(<PostComposer agents={nativeAgents} lists={[team]} initialBody={before + after} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, '@dev', { initialSelectionStart: before.length, initialSelectionEnd: before.length });
  await user.keyboard('{Enter}');
  expect(input).toHaveValue(expected);
  expect(screen.queryByRole('listbox')).toBeNull();
});

it('prioritizes list members without excluding other agents or revealing archived members', async () => {
  const user = userEvent.setup();
  const props = { agents, onEvent: vi.fn() };
  const { rerender } = render(<PostComposer {...props} priorityAgentIds={['a2', 'a3']} />);
  await user.type(screen.getByRole('textbox'), '@');
  const options = screen.getAllByRole('option');
  expect(options).toHaveLength(2);
  expect(options[0]).toHaveAccessibleName(/@晨报/);
  expect(options[1]).toHaveAccessibleName(/@ivy/);
  rerender(<PostComposer {...props} priorityAgentIds={['a1']} />);
  await user.keyboard('{Enter}');
  expect(screen.getByRole('textbox')).toHaveValue('@ivy ');
});

it('suggests only available agents, supports keyboard selection and posts the actual handle', async () => {
  const user = userEvent.setup();
  const result = makePost({ body: '@晨报 来一份' });
  const fetch = vi.fn(async (path: string) => Response.json(path === '/api/agents/a2/native-skills'
    ? { agentId: 'a2', syntax: 'dollar', skills: [] } : result));
  vi.stubGlobal('fetch', fetch);
  const onEvent = vi.fn();
  render(<PostComposer agents={agents} onEvent={onEvent} />);
  const input = screen.getByRole('textbox');
  expect(screen.getByText('仅私密备忘')).toBeVisible();
  await user.type(input, '@');
  expect(screen.getAllByRole('option')).toHaveLength(2);
  expect(screen.queryByText('旧助手')).toBeNull();
  await user.keyboard('{ArrowDown}{Enter}');
  expect(input).toHaveValue('@晨报 ');
  expect(screen.getByText('将通知 @晨报')).toBeVisible();
  await user.type(input, '来一份');
  await user.click(screen.getByRole('button', { name: '发布' }));
  expect(fetch).toHaveBeenCalledWith('/api/posts', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ body: '@晨报 来一份', attachmentIds: [] }),
  }));
  expect(onEvent).toHaveBeenCalledWith({ type: 'post.created', data: result });
  expect(input).toHaveValue('');
});

it('inserts a clicked handle at the caret and leaves inline code and email private', async () => {
  const user = userEvent.setup();
  render(<PostComposer agents={agents} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, 'a@ivy `@晨报`');
  expect(screen.getByText('仅私密备忘')).toBeVisible();
  await user.type(input, ' 请@常');
  await user.click(screen.getByRole('option'));
  expect(input).toHaveValue('a@ivy `@晨报` 请@ivy ');
});

it('pastes, drops and removes files before posting the remaining attachment IDs', async () => {
  const user = userEvent.setup();
  const fetch = vi.fn(async (path: string, options: RequestInit) => {
    if (path !== '/api/uploads') return Response.json(makePost());
    const file = (options.body as FormData).get('file') as File;
    return Response.json({ id: file.name, originalName: file.name, url: '/api/uploads/file', mimeType: file.type,
      isImage: file.type.startsWith('image/') });
  });
  vi.stubGlobal('fetch', fetch);
  render(<PostComposer agents={agents} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  fireEvent.paste(input, { clipboardData: { files: [new File(['a'], '截图.png', { type: 'image/png' })] } });
  await screen.findByAltText('截图.png');
  fireEvent.drop(input, { dataTransfer: { files: [
    new File(['b'], '清单.txt'), new File(['<svg/>'], '图标.svg', { type: 'image/svg+xml' }),
  ] } });
  await screen.findByText('清单.txt');
  expect(await screen.findByText('图标.svg')).toBeVisible();
  expect(screen.queryByAltText('图标.svg')).toBeNull();
  await user.click(screen.getByRole('button', { name: '移除 图标.svg' }));
  await user.click(screen.getByRole('button', { name: '移除 截图.png' }));
  await user.click(screen.getByRole('button', { name: '发布' }));
  await waitFor(() => expect(fetch).toHaveBeenLastCalledWith('/api/posts', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ body: '', attachmentIds: ['清单.txt'] }),
  })));
});

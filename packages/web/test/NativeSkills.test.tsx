import type { Agent, NativeSkill, NativeSkillCatalog, Skill } from '@z/shared';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { ChatPage } from '../src/ChatPage';
import { clearProviderCaches } from '../src/providerCache';
import { agent, skill } from './fixtures';

afterEach(() => localStorage.clear());

const menu = () => within(screen.getByRole('listbox'));
const path = '/api/agents/a1/native-skills';
const plan: NativeSkill = {
  command: 'toolkit:plan', name: 'Plan', description: '设计系统架构', source: 'plugin', plugin: 'toolkit',
};
const explain: NativeSkill = { command: 'explain', name: '搭档', description: '协作编程', source: 'builtin' };
const review: NativeSkill = { ...explain, command: 'Review', name: 'Review', description: '原生审查' };

function catalog(skills: NativeSkill[], syntax: NativeSkillCatalog['syntax'] = 'dollar') {
  return Response.json({ agentId: 'a1', syntax, skills });
}

function chat(current: Agent = agent(), skills: Skill[] = []) {
  const onEvent = vi.fn();
  const page = (target: Agent) => <ChatPage agentId={target.id} agents={[target]} chats={[]} skills={skills}
    detail={{ agent: target, turns: [], activeRuns: [], approvals: [] }} onEvent={onEvent} />;
  const view = render(page(current));
  return {
    input: screen.getByRole('textbox', { name: '写私聊消息' }), user: userEvent.setup(), onEvent,
    update: (target: Agent) => view.rerender(page(target)), unmount: view.unmount,
  };
}

it('offers plugin commands without Atline skills and keeps the menu open across colons and dots', async () => {
  const dotted = { ...explain, command: 'tool.inspect', source: 'project' as const };
  const request = vi.fn(async () => catalog([explain, plan, dotted], 'slash'));
  vi.stubGlobal('fetch', request);
  const { user, input } = chat(agent({ adapterType: 'claude_code' }));
  await user.type(input, '/');
  expect(await screen.findByText('工具原生技能')).toBeVisible();
  expect(screen.queryByText('Atline 技能包')).toBeNull();
  expect(screen.getByText('toolkit')).toBeVisible();
  expect(screen.getByText('设计系统架构')).toBeVisible();
  expect(screen.getByText('内置')).toBeVisible();
  await user.keyboard('toolkit:pl');
  expect(menu().getByRole('option')).toHaveAccessibleName(/\/toolkit:plan/);
  await user.keyboard('{Enter}');
  expect(input).toHaveValue('/toolkit:plan ');
  expect(screen.getByText('将调用原生技能 /toolkit:plan')).toBeVisible();
  expect(screen.queryByRole('listbox')).toBeNull();
  await user.clear(input);
  await user.type(input, '/tool.i{Enter}');
  expect(input).toHaveValue('/tool.inspect ');
  await user.clear(input);
  await user.type(input, '$ex');
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(request).toHaveBeenCalledExactlyOnceWith(path, expect.anything());
});

it('ranks exact commands above prefixes and substrings and searches names, plugins and descriptions', async () => {
  const other = { ...explain, command: 'z-explain', name: '检索', description: '查询日志', plugin: 'debugger' };
  const explainer = { ...explain, command: 'explainer', name: '浏览器', description: '打开网页' };
  vi.stubGlobal('fetch', vi.fn(async () => catalog([other, explainer, explain, plan])));
  const { input, user } = chat();
  await user.type(input, '/EXPLAIN');
  const options = within(await screen.findByRole('listbox')).getAllByRole('option');
  expect(options.map(row => row.querySelector('strong')?.textContent)).toEqual(['/explain', '/explainer', '/z-explain']);
  for (const term of ['检索', 'debug', '日志']) {
    fireEvent.change(input, { target: { value: '/' + term } });
    expect(menu().getByRole('option')).toHaveTextContent('/z-explain');
  }
  fireEvent.change(input, { target: { value: '/plan' } });
  expect(menu().getByRole('option', { selected: true })).toHaveTextContent('/toolkit:plan');
});

it('navigates native and Atline groups together, while dollar completion only inserts native commands', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => catalog([explain])));
  const { input, user } = chat(agent(), [{ ...skill, sourceMissing: true }]);
  await user.type(input, '/');
  await screen.findByText('工具原生技能');
  expect(screen.getByText('Atline 技能包')).toBeVisible();
  expect(menu().getByRole('option', { selected: true })).toHaveTextContent('/explain');
  await user.keyboard('{ArrowDown}');
  const selected = menu().getByRole('option', { selected: true });
  expect(selected).toHaveAccessibleName(/代码审查.*文件缺失/);
  expect(input).toHaveAttribute('aria-activedescendant', selected.id);
  await user.keyboard('{ArrowUp}{Enter}');
  expect(input).toHaveValue('/explain ');
  await user.clear(input);
  await user.type(input, '$');
  expect(menu().getAllByRole('option')).toHaveLength(1);
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('listbox')).toBeNull();
  await user.keyboard('ex{Enter}');
  expect(input).toHaveValue('$explain ');
  expect(screen.getByText('将调用原生技能 /explain')).toBeVisible();
});

it('keeps focus and the old menu during refresh, then replaces the cached catalog', async () => {
  let finish!: (response: Response) => void;
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(catalog([explain]))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.stubGlobal('fetch', request);
  const { input, user, unmount } = chat();
  await user.type(input, '/');
  await user.click(await screen.findByRole('button', { name: /刷新/ }));
  expect(request).toHaveBeenLastCalledWith(path + '?refresh=1', expect.anything());
  expect(input).toHaveFocus();
  expect(menu().getByRole('option')).toHaveTextContent('/explain');
  await act(async () => finish(catalog([plan])));
  expect(menu().getByRole('option')).toHaveTextContent('/toolkit:plan');
  unmount();
  const next = chat();
  await next.user.click(next.input);
  await next.user.keyboard('t');
  expect(menu().getByRole('option')).toHaveTextContent('/toolkit:plan');
  expect(request).toHaveBeenCalledTimes(2);
});

it('keeps a keyboard selection on the same Atline skill when late native rows appear above it', async () => {
  let finish!: (response: Response) => void;
  vi.stubGlobal('fetch', () => new Promise<Response>(resolve => { finish = resolve; }));
  const weekly = { ...skill, id: 'weekly', slug: 'weekly', name: '周报' };
  const { input, user } = chat(agent(), [skill, weekly]);
  await user.type(input, '/{ArrowDown}');
  expect(menu().getByRole('option', { selected: true })).toHaveTextContent('/weekly');
  await act(async () => finish(catalog([explain, plan])));
  expect(menu().getAllByRole('option')).toHaveLength(4);
  await user.keyboard('{Enter}');
  expect(input).toHaveValue('/weekly ');
});

it('honors Escape while the first native catalog is still loading', async () => {
  let finish!: (response: Response) => void;
  vi.stubGlobal('fetch', () => new Promise<Response>(resolve => { finish = resolve; }));
  const { input, user } = chat();
  await user.type(input, '/{Escape}');
  await act(async () => finish(catalog([explain])));
  expect(screen.queryByRole('listbox')).toBeNull();
  await user.keyboard('ex');
  expect(menu().getByRole('option')).toHaveTextContent('/explain');
});

it('offers a manual retry for an empty catalog without an empty group or a failed refresh alert', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(catalog([]))
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(catalog([explain]));
  vi.stubGlobal('fetch', request);
  const { input, user } = chat();
  await user.type(input, '/');
  expect(screen.queryByRole('listbox')).toBeNull();
  await user.click(await screen.findByRole('button', { name: '刷新原生技能' }));
  expect(screen.queryByRole('alert')).toBeNull();
  await user.click(screen.getByRole('button', { name: '刷新原生技能' }));
  expect(request.mock.calls.map(([url]) => url)).toEqual([path, path + '?refresh=1', path + '?refresh=1']);
  expect(input).toHaveFocus();
  expect(menu().getByRole('option')).toHaveTextContent('/explain');
});

it('learns runtime commands after a Claude run using a normal GET that preserves runtime discovery', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(catalog([], 'slash'))
    .mockResolvedValueOnce(catalog([{ ...explain, source: 'runtime' }], 'slash'));
  vi.stubGlobal('fetch', request);
  const claude = agent({ adapterType: 'claude_code' });
  const { input, user, update } = chat(claude);
  await user.type(input, '/');
  update({ ...claude, runtimeStatus: 'running' });
  expect(request).toHaveBeenCalledOnce();
  update({ ...claude, updatedAt: '2026-12-19T02:00:00.000Z' });
  expect(await screen.findByText('运行时')).toBeVisible();
  expect(request.mock.calls.map(([url]) => url)).toEqual([path, path]);
});

it('recognizes an explicit Pi alias in the preview without doubling its prefix', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => catalog([explain], 'pi_skill')));
  const { input, user } = chat(agent({ adapterType: 'pi_rpc' }));
  await user.type(input, '/skill:explain ');
  expect(await screen.findByText('将调用原生技能 /explain')).toBeVisible();
});

it('gives a matching Atline slug precedence and previews the first other native command', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => catalog([review, explain, plan, { ...explain, command: 'review-diff' }])));
  const { input, user } = chat(agent(), [skill]);
  await user.type(input, '/review');
  await screen.findByText('工具原生技能');
  expect(screen.queryByText('原生审查')).toBeNull();
  expect(menu().getByRole('option', { selected: true })).toHaveAccessibleName(/代码审查/);
  await user.keyboard('{Enter}');
  expect(input).toHaveValue('/review ');
  expect(screen.getByText('将调用 /review')).toBeVisible();
  expect(screen.queryByText(/将调用原生技能/)).toBeNull();
  await user.keyboard('/explain /toolkit:plan ');
  expect(screen.getByText(/将调用 .*\/review.*原生技能 \/explain/)).toBeVisible();
  expect(screen.queryByText(/原生技能 .*plan/)).toBeNull();
});

it('only suppresses a dollar command when the matching Atline skill is active for the agent', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => catalog([review])));
  const { input, user, update } = chat(agent(), [skill]);
  await user.type(input, '$rev');
  await screen.findByRole('listbox');
  await user.keyboard('{Enter}');
  expect(input).toHaveValue('$Review ');
  expect(screen.getByText('将调用原生技能 /Review')).toBeVisible();
  update(agent({ skillIds: [skill.id] }));
  expect(screen.queryByText(/将调用原生技能/)).toBeNull();
  expect(screen.getByText('常驻 1 个技能')).toBeVisible();
});

it('does not complete or preview native commands in paths, URLs or code', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => catalog([explain])));
  const { input, user } = chat();
  await user.type(input, '/');
  await screen.findByRole('listbox');
  for (const value of ['https://explain', 'a/explain', 'a\\$explain', 'foo$explain', '`$explain', '~~~js\n/explain', '/other `/explain']) {
    fireEvent.change(input, { target: { value } });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.queryByText(/将调用原生技能/)).toBeNull();
  }
});

it('ignores stale catalogs after config or segment changes and never discovers archived agents', async () => {
  let finish!: (response: Response) => void;
  const request = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(catalog([explain])).mockResolvedValueOnce(catalog([plan]));
  vi.stubGlobal('fetch', request);
  const { update, unmount } = chat(agent({ lifecycleStatus: 'archived' }));
  expect(request).not.toHaveBeenCalled();
  update(agent());
  unmount();
  const next = chat();
  expect(request).toHaveBeenCalledOnce();
  const changed = agent({ adapterConfig: { wslDistro: 'Debian' } });
  next.update(changed);
  await next.user.type(next.input, '/');
  expect(await screen.findByRole('listbox')).toHaveTextContent('/explain');
  await act(async () => finish(catalog([review])));
  expect(menu().getByRole('option')).toHaveTextContent('/explain');
  next.update({ ...changed, segmentIndex: 2 });
  expect(screen.queryByText('/explain')).toBeNull();
  expect(await screen.findByRole('listbox')).toHaveTextContent('/toolkit:plan');
  expect(request).toHaveBeenCalledTimes(3);
  next.unmount();
  clearProviderCaches();
  request.mockResolvedValueOnce(catalog([]));
  chat({ ...changed, segmentIndex: 2 });
  await waitFor(() => expect(request).toHaveBeenCalledTimes(4));
});

it('keeps sending available when discovery fails, without a composer alert', async () => {
  const turn = { id: 'turn', content: '正常发送' };
  const request = vi.fn(async (url: string) => url === path
    ? Response.json({ error: '发现技能失败' }, { status: 503 }) : Response.json({ turn }));
  vi.stubGlobal('fetch', request);
  const { input, user, onEvent } = chat();
  await user.type(input, '/');
  expect(request).toHaveBeenCalledWith(path, expect.anything());
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  await user.clear(input);
  await user.type(input, '正常发送{Enter}');
  await waitFor(() => expect(input).toHaveValue(''));
  expect(request).toHaveBeenCalledTimes(2);
  expect(onEvent).toHaveBeenCalledWith({ type: 'turn.created', data: turn });
  expect(screen.queryByRole('alert')).toBeNull();
});

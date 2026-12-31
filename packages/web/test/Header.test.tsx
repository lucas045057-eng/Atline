import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Header, SearchBox, selectSidebarAgents } from '../src/Header';
import { agent } from './fixtures';

it('puts pinned agents first, followed by other live agents without archived or duplicate shortcuts', () => {
  const agents = [
    agent({ id: 'idle' }),
    agent({ id: 'waiting', runtimeStatus: 'awaiting_approval' }),
    agent({ id: 'star', isPinned: true, runtimeStatus: 'running' }),
    agent({ id: 'muted', isPinned: true, lifecycleStatus: 'muted' }),
    agent({ id: 'archived', isPinned: true, lifecycleStatus: 'archived', runtimeStatus: 'running' }),
    agent({ id: 'running', runtimeStatus: 'running' }),
    agent({ id: 'waiting', runtimeStatus: 'awaiting_approval' }),
  ];
  expect(selectSidebarAgents(agents).map(a => a.id)).toEqual(['star', 'muted', 'waiting', 'running']);
});

it('uses six non-archived shortcuts with live agents first when no visible agent is pinned', () => {
  const agents = [
    agent({ id: 'archived', isPinned: true, lifecycleStatus: 'archived' }),
    ...Array.from({ length: 7 }, (_, i) => agent({ id: String(i) })),
    agent({ id: 'live', runtimeStatus: 'running' }),
  ];
  expect(selectSidebarAgents(agents).map(a => a.id)).toEqual(['live', '0', '1', '2', '3', '4']);
});

it('links to the directory with the full non-archived count even when shortcuts are limited', () => {
  history.replaceState(null, '', '/');
  const agents = [agent({ isPinned: true }), agent({ id: 'b' }), agent({ id: 'c', lifecycleStatus: 'archived' })];
  render(<Header desktop agents={agents} visible={agents.slice(0, 2)} unreadCount={0} chatCount={0}
    lanEnabled={false} onCreate={vi.fn()} onSettings={vi.fn()} />);
  expect(screen.getByRole('link', { name: '管理全部（共 2 位）' })).toHaveAttribute('href', '/lists');
  expect(within(screen.getByRole('navigation', { name: '我的 Agent' })).getAllByRole('link')).toHaveLength(1);
});

it('finds a renamed agent under both handles and displays the current one', () => {
  render(<SearchBox agents={[agent({ handleAliases: ['earlier'] })]} />);
  for (const value of ['@EARLIER', '@ivy']) {
    fireEvent.change(screen.getByRole('searchbox'), { target: { value } });
    const result = screen.getByRole('link');
    expect(result).toHaveAttribute('href', '/agents/a1');
    expect(result).toHaveTextContent('@ivy');
  }
});

it.each([true, false])('has seven destinations and two independent badges (desktop=%s)', desktop => {
  history.replaceState(null, '', '/?tab=agents');
  render(<Header desktop={desktop} agents={[]} visible={[]} unreadCount={21} chatCount={3}
    lanEnabled={false} onCreate={vi.fn()} onSettings={vi.fn()} />);
  expect(screen.getByRole('link', { name: 'Atline 首页' })).toHaveTextContent(/^Atline$/);
  const links = within(screen.getByRole('navigation', { name: '主导航' })).getAllByRole('link');
  expect(links.map(item => [item.querySelector('span')?.textContent, item.getAttribute('href')])).toEqual([
    ['首页', '/'], ['通知', '/notifications'], ['私聊', '/chat'], ['书签', '/bookmarks'],
    ['通讯录', '/lists'], ['技能包', '/skills'], ['我的', '/me'],
  ]);
  expect(links[0]).toHaveAttribute('aria-current', 'page');
  expect(links[1]).toHaveTextContent('通知21');
  expect(links[2]).toHaveTextContent('私聊3');
});

it.each(['/lists', '/lists/l1', '/notifications', '/chat/a1', '/bookmarks', '/skills', '/me'])('selects only the current section on %s', path => {
  history.replaceState(null, '', path);
  render(<Header desktop={false} agents={[]} visible={[]} unreadCount={0} chatCount={0}
    lanEnabled={false} onCreate={vi.fn()} onSettings={vi.fn()} />);
  const nav = screen.getByRole('navigation', { name: '主导航' });
  expect(within(nav).getByRole('link', { current: 'page' })).toHaveAttribute('href', '/' + path.split('/')[1]);
  expect(nav.querySelector('.count')).toBeNull();
});

import { useState } from 'react';
import type { InspectedSkill, Skill } from '@z/shared';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { SkillsPage } from '../src/SkillsPage';
import { agent, skill } from './fixtures';

const preview: InspectedSkill = {
  name: '审查助手', slug: '审查助手', description: '检查代码与测试',
  resolvedPath: 'C:\\review\\SKILL.md', content: '先看测试。', truncated: false,
};
const linked: Skill = { ...skill, sourceMode: 'linked', sourcePath: preview.resolvedPath, content: '', agentIds: ['a1'] };

const agents = [
  agent(),
  agent({ id: 'a2', handle: 'sun', displayName: '向日葵' }),
  agent({ id: 'a3', handle: 'pine', displayName: '松树', lifecycleStatus: 'archived' }),
  agent({ id: 'a4', handle: 'oak', displayName: '橡树', lifecycleStatus: 'archived' }),
];

function Page({ initial = [], local = true }: { initial?: Skill[]; local?: boolean }) {
  const [skills, setSkills] = useState(initial);
  return <SkillsPage skills={skills} agents={agents} isLoopback={local} onEvent={event => {
    if (event.type === 'skills.updated') setSkills(event.data);
  }} />;
}

function respondWith(skills: Skill[], inspected = preview) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/skills/inspect-path') return Response.json(inspected);
    if (!init?.method) return Response.json(skills);
    return Response.json(skills[0] ?? { ok: true });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const button = (name: string) => screen.getByRole('button', { name });
const field = (name: string) => screen.getByRole('textbox', { name });
const member = (name: RegExp) => screen.getByRole('checkbox', { name });
const bodyLabel = '技能正文 (Markdown)';

it('starts empty and creates an inline skill with a server-generated slug', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([skill]);
  render(<Page />);
  expect(screen.getByText('还没有技能包')).toBeVisible();
  await user.click(button('添加技能包'));
  expect(field('名称')).toBeRequired();
  await user.type(field('名称'), ' 代码审查 ');
  expect(button('保存')).toBeDisabled();
  await user.type(field(bodyLabel), '检查改动');
  await user.click(button('保存'));
  expect(fetch).toHaveBeenCalledWith('/api/skills', expect.objectContaining({ method: 'POST' }));
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({
    name: '代码审查', sourceMode: 'inline', description: '', content: '检查改动',
  });
  const card = within(await screen.findByRole('article', { name: '代码审查' }));
  expect(card.getByText('/review')).toBeVisible();
  expect(card.getByText('未装备')).toBeVisible();
  expect(card.getByText('内置')).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps the draft and displays a server error for a conflicting slug', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([]).mockResolvedValueOnce(Response.json({ error: '该技能标识已存在' }, { status: 409 }));
  render(<Page />);
  await user.click(button('添加技能包'));
  await user.type(field('名称'), '评估');
  await user.type(field('调用标识'), '/review');
  await user.type(field(bodyLabel), '内容');
  await user.click(button('保存'));
  expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('该技能标识已存在');
  expect(field(bodyLabel)).toHaveValue('内容');
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toMatchObject({ slug: 'review' });
});

it('rejects invalid slugs and a Markdown body over the inline limit before sending', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([]);
  render(<Page />);
  await user.click(button('添加技能包'));
  const input = screen.getByLabelText('选择技能文件');
  await user.upload(input, new File(['a'.repeat(200_001)], 'large.md'));
  expect(await screen.findByRole('alert')).toHaveTextContent('200000');
  await user.upload(input, new File(['检查测试'], 'ok.md'));
  await screen.findByDisplayValue('ok');
  await user.type(field('调用标识'), '-oops');
  await user.click(button('保存'));
  expect(await screen.findByRole('alert')).toHaveTextContent('技能标识');
  expect(fetch).not.toHaveBeenCalled();
});

it('fills the manual form in the browser from Markdown or a filename and rejects oversized files', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([]);
  render(<Page local={false} />);
  await user.click(button('添加技能包'));
  const input = screen.getByLabelText('选择技能文件');
  expect(input).toHaveAttribute('accept', '.md,.markdown,.txt');
  const text = '---\nname: 审查\ndescription: 逐项检查\n---\n# 任务\n检查测试';
  await user.upload(input, new File([text], 'SKILL.md'));
  expect(await screen.findByDisplayValue('审查')).toBe(field('名称'));
  expect(field('简介')).toHaveValue('逐项检查');
  expect(field(bodyLabel)).toHaveValue('# 任务\n检查测试');
  await user.upload(input, new File(['请描述画面'], '看图.txt'));
  expect(await screen.findByDisplayValue('看图')).toBe(field('名称'));
  expect(field('简介')).toHaveValue('');
  await user.upload(input, new File([new Uint8Array(256 * 1024 + 1)], 'large.md'));
  expect(await screen.findByRole('alert')).toHaveTextContent('256 KiB');
  expect(field(bodyLabel)).toHaveValue('请描述画面');
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['inline', 'linked'] as const)('previews a folder and imports it as %s', async sourceMode => {
  const user = userEvent.setup();
  const fetch = respondWith([sourceMode === 'inline' ? skill : linked], { ...preview, truncated: true });
  render(<Page />);
  await user.click(button('添加技能包'));
  await user.click(button('从本机路径导入'));
  await user.type(field('本机路径'), 'C:\\review');
  await user.click(button('读取预览'));
  expect(fetch).toHaveBeenCalledWith('/api/skills/inspect-path', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ path: 'C:\\review' }),
  }));
  expect(await screen.findByText(preview.resolvedPath)).toBeVisible();
  expect(screen.getByText(/截断/)).toBeVisible();
  expect(field('名称')).toHaveValue('审查助手');
  expect(field('调用标识')).toHaveValue('审查助手');
  expect(field('简介')).toHaveValue('检查代码与测试');
  await user.clear(field('调用标识'));
  await user.type(field('调用标识'), 'review');
  expect(screen.getByRole('radio', { name: /关联原路径（自动同步）/ })).toBeChecked();
  expect(screen.queryByLabelText(bodyLabel)).toBeNull();
  if (sourceMode === 'inline') {
    await user.click(screen.getByRole('radio', { name: /拷贝导入到 Atline/ }));
    expect(field(bodyLabel)).toHaveValue('先看测试。');
    await user.type(field(bodyLabel), '再看实现。');
  }
  await user.click(button('保存'));
  expect(fetch).toHaveBeenCalledWith('/api/skills', expect.objectContaining({ method: 'POST' }));
  expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual({
    name: '审查助手', slug: 'review', description: '检查代码与测试', sourceMode,
    ...(sourceMode === 'inline' ? { content: '先看测试。再看实现。' } : { sourcePath: preview.resolvedPath }),
  });
  expect(await screen.findByText(sourceMode === 'inline' ? '内置' : '关联本机')).toBeVisible();
});

it.each([
  ['选文件夹', 'pick_skill_folder', 'D:\\新技能'],
  ['选文件', 'pick_skill_file', 'D:\\新技能\\SKILL.md'],
])('desktop %s fills in the chosen path and invalidates the previous preview and error', async (label, command, picked) => {
  const user = userEvent.setup();
  const invoke = vi.fn().mockResolvedValue(picked);
  vi.stubGlobal('__TAURI__', { core: { invoke } });
  const fetch = respondWith([]);
  render(<Page />);
  await user.click(button('添加技能包'));
  await user.click(button('从本机路径导入'));
  await user.type(field('本机路径'), 'C:\\review');
  await user.click(button('读取预览'));
  await screen.findByText(preview.resolvedPath);
  fetch.mockResolvedValueOnce(Response.json({ error: '读取失败' }, { status: 400 }));
  await user.click(button('读取预览'));
  expect(await screen.findByRole('alert')).toHaveTextContent('读取失败');
  expect(screen.getByText(preview.resolvedPath)).toBeVisible();
  await user.click(button(label));
  expect(invoke).toHaveBeenCalledWith(command, { initial: 'C:\\review' });
  expect(field('本机路径')).toHaveValue(picked);
  expect(screen.queryByText(preview.resolvedPath)).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('keeps the path and preview when the desktop dialog is cancelled or unavailable', async () => {
  const user = userEvent.setup();
  const invoke = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('unavailable'));
  vi.stubGlobal('__TAURI__', { core: { invoke } });
  respondWith([]);
  render(<Page />);
  await user.click(button('添加技能包'));
  await user.click(button('从本机路径导入'));
  await user.type(field('本机路径'), 'C:\\review');
  await user.click(button('读取预览'));
  await screen.findByText(preview.resolvedPath);
  await user.click(button('选文件夹'));
  await user.click(button('选文件'));
  expect(field('本机路径')).toHaveValue('C:\\review');
  expect(screen.getByText(preview.resolvedPath)).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('requires another preview after a path change and never saves a stale preview', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([]);
  render(<Page />);
  await user.click(button('添加技能包'));
  await user.click(button('从本机路径导入'));
  await user.type(field('本机路径'), 'C:\\review');
  await user.click(button('读取预览'));
  expect(await screen.findByText(preview.resolvedPath)).toBeVisible();
  expect(screen.queryByRole('button', { name: /^选文件夹?$/ })).toBeNull();
  await user.type(field('本机路径'), '2');
  expect(screen.queryByText(preview.resolvedPath)).toBeNull();
  await user.keyboard('{Enter}');
  expect(fetch).not.toHaveBeenCalledWith('/api/skills', expect.anything());
});

it('explains how to fill from a file on LAN and hides path reading', async () => {
  const user = userEvent.setup();
  render(<Page local={false} />);
  await user.click(button('添加技能包'));
  await user.click(button('从本机路径导入'));
  expect(screen.getByText(/仅在电脑本机支持读取本机路径/)).toBeVisible();
  expect(screen.queryByRole('button', { name: '读取预览' })).toBeNull();
  expect(screen.queryByLabelText('本机路径')).toBeNull();
  await user.click(button('手动新建'));
  expect(button('从文件填充 (.md)')).toBeVisible();
});

it('saves inline changes without resending untouched fields', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([{ ...skill, description: '新简介' }]);
  render(<Page initial={[skill]} />);
  await user.click(button('编辑'));
  expect(field(bodyLabel)).toHaveValue('检查改动');
  await user.clear(field('简介'));
  await user.type(field('简介'), '新简介');
  await user.type(field(bodyLabel), '！');
  await user.click(button('保存'));
  expect(fetch).toHaveBeenCalledWith('/api/skills/s1', expect.objectContaining({ method: 'PATCH' }));
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({ description: '新简介', content: '检查改动！' });
  expect(await screen.findByText('新简介')).toBeVisible();
});

it('links an inline skill using only the latest preview and discards the draft body', async () => {
  const user = userEvent.setup();
  const oldPath = 'C:\\old\\SKILL.md';
  const fetch = respondWith([{ ...linked, agentIds: [] }])
    .mockResolvedValueOnce(Response.json({ ...preview, resolvedPath: oldPath }));
  render(<Page initial={[skill]} />);
  await user.click(button('编辑'));
  await user.type(field(bodyLabel), '！');
  await user.click(button('改为关联本机路径（自动同步）'));
  expect(screen.queryByRole('button', { name: '转为 Atline 内独立副本' })).toBeNull();
  await user.type(field('本机路径'), 'C:\\old');
  expect(button('保存')).toBeDisabled();
  await user.click(button('读取预览'));
  expect(await screen.findByText(oldPath)).toBeVisible();
  expect(button('保存')).toBeEnabled();
  await user.clear(field('本机路径'));
  await user.type(field('本机路径'), 'C:\\review');
  expect(screen.queryByText(oldPath)).toBeNull();
  expect(button('保存')).toBeDisabled();
  await user.click(button('读取预览'));
  await screen.findByText(preview.resolvedPath);
  await user.click(button('保存'));
  expect(fetch).toHaveBeenCalledWith('/api/skills/s1', expect.objectContaining({ method: 'PATCH' }));
  expect(JSON.parse(String(fetch.mock.calls[2]![1]?.body))).toEqual({
    sourceMode: 'linked', sourcePath: preview.resolvedPath,
  });
  expect(await screen.findByText('关联本机')).toBeVisible();
});

it('invalidates a previous preview if rereading the same path fails while linking', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([skill]);
  render(<Page initial={[skill]} />);
  await user.click(button('编辑'));
  await user.click(button('改为关联本机路径（自动同步）'));
  await user.type(field('本机路径'), 'C:\\review');
  await user.click(button('读取预览'));
  await screen.findByText(preview.resolvedPath);
  fetch.mockResolvedValueOnce(Response.json({ error: '文件已移除' }, { status: 400 }));
  await user.click(button('读取预览'));
  expect(await screen.findByRole('alert')).toHaveTextContent('文件已移除');
  expect(screen.queryByText(preview.resolvedPath)).toBeNull();
  expect(button('保存')).toBeDisabled();
});

it('restores the inline draft when cancelling a switch to a local path', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([skill]);
  render(<Page initial={[skill]} />);
  await user.click(button('编辑'));
  await user.type(field(bodyLabel), '！');
  await user.click(button('改为关联本机路径（自动同步）'));
  await user.type(field('本机路径'), 'C:\\review');
  await user.click(button('读取预览'));
  await screen.findByText(preview.resolvedPath);
  await user.click(button('取消关联，保持内置'));
  expect(screen.queryByLabelText('本机路径')).toBeNull();
  expect(field(bodyLabel)).toHaveValue('检查改动！');
  await user.click(button('保存'));
  expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual({ content: '检查改动！' });
});

it('does not offer to link an inline skill on LAN', async () => {
  const user = userEvent.setup();
  render(<Page initial={[skill]} local={false} />);
  await user.click(button('编辑'));
  expect(field(bodyLabel)).toHaveValue('检查改动');
  expect(screen.queryByRole('button', { name: /改为关联本机路径/ })).toBeNull();
});

it('allows only metadata changes to linked skills on LAN', async () => {
  vi.stubGlobal('__TAURI__', { core: { invoke: vi.fn() } });
  const user = userEvent.setup();
  const fetch = respondWith([{ ...linked, name: '代码审查新版' }]);
  render(<Page initial={[linked]} local={false} />);
  await user.click(button('编辑'));
  expect(field('本机路径')).toHaveAttribute('readonly');
  expect(screen.queryByRole('button', { name: /^选文件夹?$/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /预览|独立副本/ })).toBeNull();
  await user.type(field('名称'), '新版');
  await user.click(button('保存'));
  expect(fetch).toHaveBeenCalledWith('/api/skills/s1', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ name: '代码审查新版' }),
  }));
});

it('rereads the current path for conversion and preserves the curated name and slug', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([skill]);
  render(<Page initial={[{ ...linked, sourceMissing: true }]} />);
  expect(screen.getByText('文件缺失')).toBeVisible();
  expect(screen.getByTitle(preview.resolvedPath)).toBeVisible();
  expect(screen.getByText('已装备 1 位 Agent')).toBeVisible();
  await user.click(button('编辑'));
  await user.clear(field('本机路径'));
  await user.type(field('本机路径'), 'C:\\review');
  await user.click(button('重新读取预览'));
  expect(await within(screen.getByRole('dialog')).findByText(preview.resolvedPath)).toBeVisible();
  fetch.mockResolvedValueOnce(Response.json({ ...preview, content: '最新内容' }));
  await user.click(button('转为 Atline 内独立副本'));
  expect(await screen.findByDisplayValue('最新内容')).toBe(field(bodyLabel));
  expect(field('调用标识')).toHaveValue('review');
  expect(field('名称')).toHaveValue('代码审查');
  expect(fetch.mock.calls[1]![0]).toBe('/api/skills/inspect-path');
  expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual({ path: 'C:\\review' });
  await user.click(button('保存'));
  expect(JSON.parse(String(fetch.mock.calls[2]![1]?.body))).toEqual({ sourceMode: 'inline', content: '最新内容' });
  expect(await screen.findByText('内置')).toBeVisible();
});

it('does not overwrite a live equipment update when only the name was edited', async () => {
  const user = userEvent.setup();
  const updated = { ...skill, agentIds: ['a2'] };
  const fetch = respondWith([updated]);
  const props = { agents, isLoopback: true, onEvent: vi.fn() };
  const { rerender } = render(<SkillsPage {...props} skills={[skill]} />);
  await user.click(button('编辑'));
  await user.type(field('名称'), '新版');
  rerender(<SkillsPage {...props} skills={[updated]} />);
  expect(member(/向日葵/)).toBeChecked();
  await user.click(button('保存'));
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({ name: '代码审查新版' });
});

it('creates a skill equipped by all active agents', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([{ ...skill, agentIds: ['a1', 'a2'] }]);
  render(<Page />);
  await user.click(button('添加技能包'));
  await user.type(field('名称'), skill.name);
  await user.type(field(bodyLabel), skill.content);
  expect(screen.queryByRole('checkbox', { name: /松树|橡树/ })).toBeNull();
  await user.click(button('全选'));
  expect(member(/常春藤/)).toBeChecked();
  expect(member(/向日葵/)).toBeChecked();
  await user.click(button('保存'));
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).agentIds).toEqual(['a1', 'a2']);
  expect(await screen.findByText('已装备 2 位 Agent')).toBeVisible();
});

it('keeps equipped archived agents available after deselection and saves an explicit empty selection', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([skill]);
  render(<Page initial={[{ ...skill, agentIds: ['a3', 'a1'] }]} />);
  await user.click(button('编辑'));
  expect(member(/常春藤/)).toBeChecked();
  expect(member(/松树/)).toBeChecked();
  expect(screen.getByText(/已归档/)).toBeVisible();
  expect(screen.queryByRole('checkbox', { name: /橡树/ })).toBeNull();
  await user.click(member(/松树/));
  expect(member(/松树/)).not.toBeChecked();
  await user.click(button('全选'));
  expect(member(/松树/)).toBeChecked();
  expect(member(/向日葵/)).toBeChecked();
  await user.click(member(/向日葵/));
  expect(button('保存')).toBeDisabled();
  await user.click(button('清空'));
  expect(member(/松树/)).not.toBeChecked();
  expect(member(/常春藤/)).not.toBeChecked();
  await user.click(button('保存'));
  expect(fetch).toHaveBeenCalledWith('/api/skills/s1', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ agentIds: [] }),
  }));
  expect(await screen.findByText('未装备')).toBeVisible();
});

it('equips agents from the card without editing skill fields and refreshes the count', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([{ ...linked, agentIds: ['a1', 'a2'] }]);
  render(<Page initial={[linked]} local={false} />);
  await user.click(button('装备'));
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.queryByLabelText('名称')).toBeNull();
  expect(member(/常春藤/)).toBeChecked();
  await user.click(member(/向日葵/));
  await user.click(dialog.getByRole('button', { name: /保存/ }));
  expect(fetch).toHaveBeenCalledWith('/api/skills/s1', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ agentIds: ['a1', 'a2'] }),
  }));
  expect(fetch).toHaveBeenLastCalledWith('/api/skills', expect.anything());
  expect(await screen.findByText('已装备 2 位 Agent')).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('cancels deletion without writing, then deletes only on confirmation', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([]);
  render(<Page initial={[linked]} />);
  await user.click(button('删除'));
  expect(screen.getByText('删除这个技能包？已装备它的 Agent 会自动卸下。')).toBeVisible();
  await user.click(button('取消'));
  expect(fetch).not.toHaveBeenCalled();
  await user.click(button('删除'));
  await user.click(button('确认删除'));
  expect(fetch).toHaveBeenCalledWith('/api/skills/s1', { method: 'DELETE' });
  expect(await screen.findByText('还没有技能包')).toBeVisible();
});

it('does not replace a newer skill event with a late refresh', async () => {
  const user = userEvent.setup();
  let resolve!: (response: Response) => void;
  const refresh = new Promise<Response>(done => { resolve = done; });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ ok: true })).mockReturnValueOnce(refresh));
  const props = { agents: [], isLoopback: true, onEvent: vi.fn() };
  const { rerender } = render(<SkillsPage {...props} skills={[skill]} />);
  await user.click(button('删除'));
  await user.click(button('确认删除'));
  rerender(<SkillsPage {...props} skills={[{ ...skill, id: 's2' }]} />);
  await act(async () => { resolve(Response.json([])); });
  expect(props.onEvent).not.toHaveBeenCalled();
});

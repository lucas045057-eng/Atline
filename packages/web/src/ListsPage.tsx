import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Agent, AgentList, Skill, SseEvent, UpdateAgentListInput } from '@z/shared';
import { ArrowDown, ArrowUp, ChevronLeft, Pencil, Pin, PinOff, Trash2, UserPlus } from 'lucide-react';
import { api, del, errorText, patch, post } from './api';
import { AgentDirectory } from './AgentDirectory';
import { Link, replaceRoute } from './navigation';
import { PostComposer } from './PostComposer';
import { Avatar, Modal } from './ui';
import './lists.css';

const endpoint = (id: string) => '/api/lists/' + encodeURIComponent(id);
const pinLimit = '最多置顶 5 个列表';

interface Props {
  listId?: string;
  lists: AgentList[];
  agents: Agent[];
  skills?: Skill[];
  onCreate: () => void;
  onEvent: (event: SseEvent) => void;
  children?: ReactNode;
}

interface EditorProps {
  list?: AgentList;
  membersOnly?: boolean;
  agents: Agent[];
  full: boolean;
  pending: boolean;
  error: string;
  onClose: () => void;
  onSave: (input: UpdateAgentListInput) => void;
}

function ListEditor({ list, membersOnly, agents, full, pending, error, onClose, onSave }: EditorProps) {
  const [changes, setChanges] = useState<UpdateAgentListInput>({});
  const { name = '', description = '', isPinned = false } = { ...list, ...changes };
  const existing = membersOnly ? list?.agentIds ?? [] : [];
  const agentIds = membersOnly
    ? (changes.agentIds ?? []).filter(id => !existing.includes(id) && agents.some(agent => agent.id === id))
    : changes.agentIds ?? list?.agentIds ?? [];
  const limited = full && !list?.isPinned;
  const valid = membersOnly ? agentIds.length > 0
    : Boolean(name.trim()) && !(limited && isPinned) && (!list || Object.keys(changes).length > 0);
  return <Modal title={membersOnly ? '添加成员' : list ? '编辑列表' : '新建列表'}
    onClose={onClose} busy={pending} unsaved={Object.keys(changes).length > 0}>
    <form onSubmit={event => {
      event.preventDefault();
      if (!valid || pending) return;
      // Save only edited fields so an incoming list update can still change the others.
      onSave(membersOnly ? { agentIds } : list ? { ...changes, name: changes.name?.trim() }
        : { name: name.trim(), description, isPinned, agentIds });
    }}>
      <fieldset className="list-editor" disabled={pending}>
        {!membersOnly && <>
          <label className="field">列表名称
            <input required maxLength={40} value={name} placeholder="例如，每日简报"
              onChange={e => setChanges({ ...changes, name: e.target.value })} />
          </label>
          <label className="field">描述
            <textarea rows={2} maxLength={200} placeholder="选填" value={description}
              onChange={e => setChanges({ ...changes, description: e.target.value })} />
          </label>
        </>}
        <fieldset className="member-picker">
          <legend>选择成员 <span className="muted">已选 {existing.length + agentIds.length} 位</span></legend>
          <div>
            {agents.map(agent => <label key={agent.id}>
              <Avatar avatar={agent.avatar} size={34} />
              <span className="min-w-0">
                <strong className="block truncate">{agent.displayName}</strong>
                <small className="block muted truncate">@{agent.handle}</small>
              </span>
              {agent.lifecycleStatus === 'archived' && <small className="muted shrink-0">已归档</small>}
              <input type="checkbox" checked={existing.includes(agent.id) || agentIds.includes(agent.id)}
                disabled={existing.includes(agent.id)}
                onChange={e => setChanges({ ...changes, agentIds: e.target.checked
                  ? [...agentIds, agent.id] : agentIds.filter(id => id !== agent.id) })} />
            </label>)}
            {!agents.length && <p className="muted">还没有 Agent，可以稍后再添加成员。</p>}
          </div>
        </fieldset>
        {!membersOnly && <div>
          <label className="list-pin-option">
            <input type="checkbox" checked={isPinned} disabled={limited && !isPinned}
              onChange={e => setChanges({ ...changes, isPinned: e.target.checked })} />置顶到首页顶部
          </label>
          {limited && <p className="muted">{pinLimit}，请先取消一个置顶。</p>}
        </div>}
        {error && <p role="alert" className="error">{error}</p>}
        <button className="btn primary self-end" disabled={!valid || pending}>
          {pending ? '保存中…' : membersOnly ? '添加成员' : list ? '保存修改' : '创建列表'}
        </button>
      </fieldset>
    </form>
  </Modal>;
}

export function ListsPage({ listId, lists, agents, skills, onCreate, onEvent, children }: Props) {
  const [editor, setEditor] = useState<{ id?: string; membersOnly?: boolean }>();
  const [confirming, setConfirming] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const current = useRef<AgentList[] | null>(lists);
  useLayoutEffect(() => {
    current.current = lists;
    return () => { current.current = null; };
  }, [lists]);
  const pinned = lists.filter(list => list.isPinned).sort((a, b) => a.pinOrder - b.pinOrder);
  const full = pinned.length >= 5;
  const detail = lists.find(list => list.id === listId);
  const editing = lists.find(list => list.id === editor?.id);
  const byId = new Map(agents.map(agent => [agent.id, agent]));

  async function run(write: () => Promise<unknown>) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await write();
      setEditor(undefined);
      setConfirming(undefined);
    } catch (e) { setError(errorText(e)); }
    // Each PATCH returns just one row. Read the canonical order even after a partial swap.
    const before = current.current;
    if (!before) return;
    try {
      const data = await api<AgentList[]>('/api/lists');
      if (before === current.current) onEvent({ type: 'lists.updated', data });
    } catch (e) { setError(message => message || errorText(e)); }
    finally { setPending(false); }
  }

  function move(index: number, offset: number) {
    const next = [...pinned];
    const target = index + offset;
    [next[index], next[target]] = [pinned[target]!, pinned[index]!];
    void run(async () => {
      for (const [pinOrder, item] of next.entries()) {
        if (item.pinOrder !== pinOrder) await patch(endpoint(item.id), { pinOrder });
      }
    });
  }

  function openEditor(id?: string, membersOnly = false) {
    setError('');
    setConfirming(undefined);
    setEditor({ id, membersOnly });
  }

  function actions(list: AgentList) {
    const index = pinned.indexOf(list);
    const limited = !list.isPinned && full;
    if (confirming === list.id) return <div className="list-confirm">
      <p>删除这个分组？成员和动态都会保留。</p>
      <button className="btn" disabled={pending} onClick={() => setConfirming(undefined)}>取消</button>
      <button className="btn danger" disabled={pending}
        onClick={() => void run(async () => {
          await del(endpoint(list.id));
          if (detail) replaceRoute('/lists');
        })}>确认删除</button>
    </div>;
    return <div className="list-actions">
      <button aria-pressed={list.isPinned} disabled={pending || limited} title={limited ? pinLimit : undefined}
        onClick={() => void run(() => patch(endpoint(list.id), { isPinned: !list.isPinned }))}>
        {list.isPinned ? <><PinOff size={16} />取消置顶</> : <><Pin size={16} />置顶</>}
      </button>
      {!detail && list.isPinned && <>
        <button className="list-arrow" aria-label="上移" title="上移" disabled={pending || index === 0}
          onClick={() => move(index, -1)}><ArrowUp size={17} /></button>
        <button className="list-arrow" aria-label="下移" title="下移" disabled={pending || index === pinned.length - 1}
          onClick={() => move(index, 1)}><ArrowDown size={17} /></button>
      </>}
      <button className="list-edit" disabled={pending} onClick={() => openEditor(list.id)}><Pencil size={15} />{detail ? '编辑' : '编辑列表'}</button>
      {!detail && <button disabled={pending} onClick={() => openEditor(list.id, true)}>
        <UserPlus size={16} />添加成员
      </button>}
      <button className="list-delete" disabled={pending} onClick={() => setConfirming(list.id)}>
        <Trash2 size={15} />删除
      </button>
    </div>;
  }

  function members(list: AgentList) {
    return list.agentIds.map(id => byId.get(id)).filter(agent => agent !== undefined);
  }

  function renderLists() {
    if (!listId) return <AgentDirectory agents={agents} lists={lists} onCreate={onCreate} onEvent={onEvent}
      pending={pending} onNewList={() => openEditor()} listActions={actions}
      onDeleteList={id => { setError(''); setConfirming(id); }}
      onGroupChange={() => { setConfirming(undefined); setError(''); }} />;
    if (!detail) return <p role="status" className="loading">列表不存在，可能已被删除。</p>;
    return <>
      <section className="feed-sheet list-detail">
        <header>
          <h1>{detail.name}</h1>
          {detail.description && <p className="list-description">{detail.description}</p>}
          {detail.agentIds.length ? <div className="list-chips">
            {members(detail).map(agent => <Link key={agent.id} href={'/agents/' + encodeURIComponent(agent.id)}>
              <Avatar avatar={agent.avatar} size={25} /><span className="truncate">{agent.displayName}</span>
            </Link>)}
          </div> : <p className="list-description">还没有成员，编辑列表就能添加。</p>}
          {actions(detail)}
          {full && !detail.isPinned && <p className="muted text-sm">{pinLimit}，请先取消一个置顶。</p>}
        </header>
        <PostComposer key={detail.id} agents={agents} lists={lists} skills={skills}
          priorityListId={detail.id} priorityAgentIds={detail.agentIds} onEvent={onEvent} />
      </section>
      {children}
    </>;
  }

  const showEditor = editor && (!editor.id || editing);
  return <>
    {listId && <div className="back-row">
      <Link href="/lists" className="btn back-link"><ChevronLeft size={17} />返回列表</Link>
    </div>}
    {!showEditor && error && <p role="alert" className="error my-3">{error}</p>}
    {renderLists()}
    {showEditor && <ListEditor list={editing} membersOnly={editor.membersOnly} agents={agents} full={full} pending={pending} error={error}
      onClose={() => { setEditor(undefined); setError(''); }}
      onSave={input => void run(() => {
        if (!editing) return post('/api/lists', input);
        if (editor.membersOnly) return post('/api/agents/batch', {
          action: 'addToList', agentIds: input.agentIds, listId: editing.id,
        });
        return patch(endpoint(editing.id), input);
      })} />}
  </>;
}

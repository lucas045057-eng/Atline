import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  inferProviderId, LifecycleStatusSchema, ProviderIdSchema,
  type Agent, type AgentList, type BatchAgentsAction, type ProviderId, type SseEvent,
} from '@z/shared';
import {
  Archive, ArrowUpRight, BellOff, CircleCheck, Folder, FolderMinus, MessageCircle,
  Pin, Plus, Search, Star, Trash2, Users, X,
} from 'lucide-react';
import { agentNameMatcher } from './agentNames';
import { post } from './api';
import { DeleteAgentDialog } from './DeleteAgentDialog';
import { chatHref, Link } from './navigation';
import { agentToolLabel, LiveAvatar, toolNames } from './ui';
import { useCardAction } from './useCardAction';

interface Props {
  agents: Agent[];
  lists: AgentList[];
  pending: boolean;
  onCreate: () => void;
  onNewList: () => void;
  onDeleteList: (id: string) => void;
  onGroupChange: () => void;
  listActions: (list: AgentList) => ReactNode;
  onEvent: (event: SseEvent) => void;
}

const permissions = { safe_approval: '安全审批', trust_workspace: '工作区信任', full_access: '完全访问' };
const capabilities = [
  { label: '自主', matches: (agent: Agent) => agent.autonomous.enabled },
  { label: '定时', matches: (agent: Agent) => agent.cronEnabled },
  { label: 'Worktree', matches: (agent: Agent) => agent.worktreeEnabled },
];

type Write = (action: BatchAgentsAction) => void;

function GroupPicker({ agent, lists, disabled, write }: {
  agent: Agent; lists: AgentList[]; disabled: boolean; write: Write;
}) {
  const [open, setOpen] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);
  return <div ref={picker}
    onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={event => {
      if (event.key === 'Escape') {
        setOpen(false);
        event.currentTarget.querySelector('button')?.focus();
      }
    }}>
    <button aria-expanded={open} onClick={() => setOpen(!open)}><Folder size={15} />分组</button>
    {open && <div className="directory-popover card">
      {!lists.length && <p className="muted">还没有列表</p>}
      {lists.map(list => {
        const checked = list.agentIds.includes(agent.id);
        return <label key={list.id}>
          <input type="checkbox" disabled={disabled} checked={checked}
            onChange={() => write({ action: checked ? 'removeFromList' : 'addToList', agentIds: [agent.id], listId: list.id })} />
          <span className="truncate">{list.name}</span>
        </label>;
      })}
    </div>}
  </div>;
}

function DirectoryRow({ agent, lists, groups, batch, checked, disabled, write, onCheck, onGroup, onDelete }: {
  agent: Agent; lists: AgentList[]; groups: AgentList[]; batch: boolean; checked: boolean; disabled: boolean;
  write: Write; onCheck: () => void; onGroup: (id: string) => void; onDelete: () => void;
}) {
  const { id, displayName, handle, lifecycleStatus, isPinned, workspacePath } = agent;
  const star = isPinned ? '取消星标' : '星标置顶';
  const tool = [agentToolLabel(agent), agent.adapterConfig.model].filter(Boolean).join(' · ');
  return <article className="directory-row" aria-label={displayName}>
    {batch && <input type="checkbox" aria-label={'选择 ' + displayName} checked={checked} onChange={onCheck} />}
    <LiveAvatar avatar={agent.avatar} size={40} status={agent.runtimeStatus} />
    <div className="directory-info">
      <div className="directory-identity">
        <Link className="truncate" href={'/agents/' + encodeURIComponent(id)}>{displayName}</Link>
        <span className="muted truncate">@{handle}</span>
        {lifecycleStatus !== 'active' && <small>{lifecycleStatus === 'muted' ? '静音' : '已归档'}</small>}
        {groups.map(list => <button key={list.id} className="truncate" title={list.name} aria-label={'查看分组 ' + list.name}
          onClick={() => onGroup(list.id)}>{list.name}</button>)}
      </div>
      <div className="directory-meta">
        <span className="truncate" title={tool}>{tool}</span>
        <small>{permissions[agent.permissionMode]}</small>
        {workspacePath && <span className="directory-path truncate" title={workspacePath}>{workspacePath}</span>}
        {capabilities.filter(item => item.matches(agent)).map(item => <small key={item.label}>{item.label}</small>)}
      </div>
    </div>
    <div className="directory-actions">
      <button aria-label={star} title={star} aria-pressed={isPinned} disabled={disabled}
        onClick={() => write({ action: 'pin', agentIds: [id], isPinned: !isPinned })}>
        <Star size={17} fill={isPinned ? 'currentColor' : 'none'} />
      </button>
      <Link href={chatHref(id)}><MessageCircle size={15} />私聊</Link>
      <GroupPicker agent={agent} lists={lists} disabled={disabled} write={write} />
      <select aria-label="生命周期" value={lifecycleStatus} disabled={disabled}
        onChange={event => write({ action: 'lifecycle', agentIds: [id], status: LifecycleStatusSchema.parse(event.target.value) })}>
        <option value="active">活跃</option>
        <option value="muted">静音</option>
        <option value="archived">归档</option>
      </select>
      <button aria-label="删除" title="删除" className="directory-delete" disabled={disabled} onClick={onDelete}>
        <Trash2 size={16} />
      </button>
    </div>
  </article>;
}

function BatchBar({ selected, all, lists, group, disabled, write, onToggle, onDelete }: {
  selected: Agent[]; all: boolean; lists: AgentList[]; group?: AgentList; disabled: boolean;
  write: Write; onToggle: () => void; onDelete: () => void;
}) {
  const agentIds = selected.map(agent => agent.id);
  return <fieldset className="directory-batch card" disabled={disabled}>
    <strong>已选 {selected.length} 位</strong>
    <button onClick={onToggle}>{all ? '取消全选' : '全选'}</button>
    <button onClick={() => write({ action: 'lifecycle', agentIds, status: 'archived' })}>批量归档</button>
    <button onClick={() => write({ action: 'lifecycle', agentIds, status: 'active' })}>批量恢复活跃</button>
    <button onClick={() => write({ action: 'lifecycle', agentIds, status: 'muted' })}>批量静音</button>
    <button onClick={() => write({ action: 'pin', agentIds, isPinned: true })}>批量星标</button>
    <select aria-label="加入分组" value="" disabled={!lists.length}
      onChange={e => write({ action: 'addToList', agentIds, listId: e.target.value })}>
      <option value="" disabled>加入分组</option>
      {lists.map(list => <option key={list.id} value={list.id}>{list.name}</option>)}
    </select>
    {group && <button onClick={() => write({ action: 'removeFromList', agentIds, listId: group.id })}>移出本组</button>}
    <button className="directory-delete" onClick={onDelete}>批量删除</button>
  </fieldset>;
}

export function AgentDirectory({
  agents, lists, pending, onCreate, onNewList, onDeleteList, onGroupChange, listActions, onEvent,
}: Props) {
  const [groupId, setGroupId] = useState('all');
  const [query, setQuery] = useState('');
  const [provider, setProvider] = useState<ProviderId>();
  const [filters, setFilters] = useState<string[]>([]);
  const [sort, setSort] = useState('updatedAt');
  const [batch, setBatch] = useState(false);
  const [selection, setSelection] = useState<string[]>([]);
  const [deleting, setDeleting] = useState<Agent[]>();
  const action = useCardAction();
  const latest = useRef<{ agents: Agent[]; lists: AgentList[] } | null>(null);
  useLayoutEffect(() => {
    latest.current = { agents, lists };
    return () => { latest.current = null; };
  }, [agents, lists]);
  const disabled = pending || action.pending;
  const membership = new Map<string, AgentList[]>();
  for (const list of lists) {
    for (const id of list.agentIds) {
      const groups = membership.get(id) ?? [];
      groups.push(list);
      membership.set(id, groups);
    }
  }
  const system = [
    { id: 'all', name: '全部 Agent', icon: Users, members: agents },
    { id: 'pinned', name: '星标常用', icon: Star, members: agents.filter(a => a.isPinned && a.lifecycleStatus !== 'archived') },
    { id: 'active', name: '活跃', icon: CircleCheck, members: agents.filter(a => a.lifecycleStatus === 'active') },
    { id: 'muted', name: '静音', icon: BellOff, members: agents.filter(a => a.lifecycleStatus === 'muted') },
    { id: 'archived', name: '已归档', icon: Archive, members: agents.filter(a => a.lifecycleStatus === 'archived') },
    { id: 'ungrouped', name: '未分组', icon: FolderMinus, members: agents.filter(a => !membership.has(a.id)) },
  ];
  const group = lists.find(list => 'list:' + list.id === groupId);
  const current = system.find(item => item.id === groupId) ?? system[0]!;
  const members = group ? agents.filter(a => membership.get(a.id)?.includes(group)) : current.members;
  const matchesName = agentNameMatcher(query);
  const term = query.trim().toLowerCase();
  const providers = new Set(agents.map(inferProviderId));
  const required = capabilities.filter(item => filters.includes(item.label));
  const visible = members.filter(agent =>
    (!provider || inferProviderId(agent) === provider) && required.every(item => item.matches(agent)) &&
    (matchesName(agent) || [agent.bio, agent.workspacePath, agent.adapterConfig.model].some(value => value?.toLowerCase().includes(term)))
  ).sort((a, b) => {
    if (sort === 'name') return a.displayName.localeCompare(b.displayName, 'zh-CN');
    const key = sort === 'createdAt' ? 'createdAt' : 'updatedAt';
    return Date.parse(b[key]) - Date.parse(a[key]);
  });
  const selected = visible.filter(agent => selection.includes(agent.id));
  const selectAll = () => setSelection(visible.map(agent => agent.id));

  function chooseGroup(id: string) {
    setGroupId(id);
    setSelection([]);
    onGroupChange();
  }

  function write(input: BatchAgentsAction) {
    void action.execute(async () => {
      const result = await post<{ agents?: Agent[]; lists?: AgentList[] }>('/api/agents/batch', input);
      const current = latest.current;
      if (!current) return;
      const ids = new Set(input.agentIds);
      if (input.action === 'pin' || input.action === 'lifecycle') {
        const change = input.action === 'pin' ? { isPinned: input.isPinned } : { lifecycleStatus: input.status };
        for (const agent of agents) {
          if (!ids.has(agent.id) || !current.agents.includes(agent)) continue;
          const data = result.agents?.find(item => item.id === agent.id) ?? { ...agent, ...change };
          onEvent({ type: 'agent.updated', data });
        }
      } else if (lists === current.lists) {
        const data = result.lists ?? lists.map(list => {
          if (list.id !== input.listId) return list;
          const agentIds = input.action === 'addToList' ? [...new Set([...list.agentIds, ...ids])]
            : list.agentIds.filter(id => !ids.has(id));
          return { ...list, agentIds };
        });
        onEvent({ type: 'lists.updated', data });
      }
    });
  }

  return <section className="directory-layout">
    <nav className="directory-rail" aria-label="通讯录分组">
      <h2>系统分组</h2>
      {system.map(({ id, name, icon: Icon, members }) =>
        <button key={id} className="directory-group" aria-pressed={!group && current.id === id} onClick={() => chooseGroup(id)}>
          <Icon size={16} /><span>{name}</span><small aria-hidden="true">{members.length}</small>
        </button>)}
      <div className="directory-custom">
        <h2>自定义分组</h2>
        <button disabled={disabled} onClick={onNewList}><Plus size={14} />新建列表</button>
      </div>
      {!lists.length && <p className="muted">还没有列表</p>}
      {lists.map(list => <div key={list.id} className="directory-custom-item">
        <button className="directory-group" aria-pressed={group === list} onClick={() => chooseGroup('list:' + list.id)}>
          {list.isPinned ? <Pin size={15} /> : <Folder size={16} />}
          <span className="truncate">{list.name}</span><small aria-hidden="true">{list.agentIds.length}</small>
        </button>
        <button type="button" className="directory-group-delete"
          aria-label={'删除分组 ' + list.name} title={'删除分组 ' + list.name}
          disabled={disabled}
          onClick={() => {
            setGroupId('list:' + list.id);
            setSelection([]);
            onDeleteList(list.id);
          }}>
          <Trash2 size={14} />
        </button>
      </div>)}
    </nav>
    <div className="directory-main">
      <header className="directory-toolbar">
        <h1>通讯录</h1>
        <div className="search-input">
          <Search size={16} />
          <input type="search" aria-label="搜索 Agent" placeholder="搜索名称、简介、路径或模型" value={query}
            onChange={event => { setQuery(event.target.value); setSelection([]); }} />
          {query && <button className="icon-btn" aria-label="清空搜索" onClick={() => { setQuery(''); setSelection([]); }}>
            <X size={16} />
          </button>}
        </div>
        <button className="btn" aria-pressed={batch} onClick={() => { setSelection([]); setBatch(!batch); }}>
          {batch ? '退出批量' : '批量管理'}
        </button>
        <button className="btn primary" onClick={onCreate}><Plus size={16} />新建 Agent</button>
      </header>
      <div className="directory-filters">
        <button aria-pressed={!provider} onClick={() => { setProvider(undefined); setSelection([]); }}>全部工具</button>
        {ProviderIdSchema.options.filter(id => providers.has(id) || id === provider).map(id =>
          <button key={id} aria-pressed={provider === id} onClick={() => { setProvider(id); setSelection([]); }}>
            {toolNames[id]}
          </button>)}
        {capabilities.map(({ label }) => <button key={label} aria-pressed={filters.includes(label)} onClick={() => {
          setFilters(filters.includes(label) ? filters.filter(value => value !== label) : [...filters, label]);
          setSelection([]);
        }}>{label}</button>)}
        <select aria-label="排序" value={sort} onChange={event => setSort(event.target.value)}>
          <option value="updatedAt">最近更新</option>
          <option value="createdAt">创建时间</option>
          <option value="name">名称</option>
        </select>
      </div>
      {group && <section aria-label="管理分组" className="directory-list card">
        <header>
          <h2>{group.name}</h2>
          <span className="muted">{group.agentIds.length} 位成员</span>
          <Link href={'/lists/' + encodeURIComponent(group.id)}>查看该组动态<ArrowUpRight size={15} /></Link>
        </header>
        {group.description && <p className="list-description">{group.description}</p>}
        {listActions(group)}
        {!group.isPinned && lists.filter(list => list.isPinned).length >= 5 &&
          <p className="muted text-sm">首页已置顶 5 个列表。取消一个置顶后，可以换上其他列表。</p>}
      </section>}
      {batch && (selected.length ? <BatchBar selected={selected} all={selected.length === visible.length}
        lists={lists} group={group} disabled={disabled} write={write} onDelete={() => setDeleting(selected)}
        onToggle={() => selected.length === visible.length ? setSelection([]) : selectAll()} />
        : visible.length > 0 && <button className="directory-select" onClick={selectAll}>全选</button>)}
      {action.error && <p role="alert" className="error">{action.error}</p>}
      <div className="card">
        {!visible.length && <p className="loading">{!agents.length ? '还没有 Agent' :
          !members.length ? '该分组暂无成员' : '没有符合条件的 Agent'}</p>}
        {visible.map(agent => <DirectoryRow key={agent.id} agent={agent} lists={lists} groups={membership.get(agent.id) ?? []}
          batch={batch} checked={selection.includes(agent.id)} disabled={disabled} write={write}
          onCheck={() => setSelection(selection.includes(agent.id) ? selection.filter(id => id !== agent.id) : [...selection, agent.id])}
          onGroup={id => chooseGroup('list:' + id)} onDelete={() => setDeleting([agent])} />)}
      </div>
    </div>
    {deleting && <DeleteAgentDialog agents={deleting} onEvent={onEvent} onClose={() => setDeleting(undefined)}
      onDeleted={ids => setSelection(selection.filter(id => !ids.includes(id)))} />}
  </section>;
}

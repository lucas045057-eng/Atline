import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type TextareaHTMLAttributes } from 'react';
import {
  extractMentions, extractNativeSkillCommand, extractSkillInvocations, indexAgentHandles,
  type Agent, type AgentList, type Attachment, type NativeSkill, type Skill,
} from '@z/shared';
import { AtSign, ChevronRight, FileText, Paperclip, RefreshCw, Sparkles, Terminal, Users, X } from 'lucide-react';
import { agentNameMatcher } from './agentNames';
import { api, errorText } from './api';
import { canPreview } from './Attachments';
import { Avatar } from './ui';
import type { NativeSkillItem } from './useNativeSkills';

function useDraftInput(body: string) {
  const input = useRef<HTMLTextAreaElement>(null);
  const resize = useCallback(() => {
    const field = input.current!;
    field.style.height = 'auto';
    field.style.height = field.scrollHeight + 'px';
  }, []);
  useLayoutEffect(resize, [body, resize]);
  useLayoutEffect(() => {
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [resize]);
  return input;
}

function mentionAt(body: string, caret: number) {
  const token = body.slice(0, caret).match(/@([\w\p{Script=Han}-]*)$/u);
  if (!token || token.index === undefined) return;
  const start = token.index;
  if (!extractMentions(body.slice(0, start) + '@_', ['_']).length) return;
  return { start, query: token[1]! };
}

type ListChoice = { list: AgentList; members: Agent[] };

function matchingLists(lists: AgentList[], agents: Agent[], query: string, priorityListId?: string) {
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  const term = query.toLowerCase();
  const choices: ListChoice[] = [];
  for (const list of lists) {
    const name = list.name.toLowerCase();
    if (term && !name.includes(term) && !name.replace(/\s+/g, '').includes(term)) continue;
    const members = [...new Set(list.agentIds)].map(id => byId.get(id)).filter(agent => agent !== undefined);
    if (!members.length) continue;
    if (list.id === priorityListId) choices.unshift({ list, members });
    else choices.push({ list, members });
  }
  return choices;
}

const skillBoundary = /[\w@+%#./\\?&=:$-]/;

export function skillAt(body: string, caret: number, allowDollar = false) {
  const token = body.slice(0, caret).match(/([/$])([\p{L}\p{N}_:.-]*)$/u);
  if (!token || token.index === undefined) return;
  const symbol = token[1]!;
  if (symbol === '$' && !allowDollar) return;
  const start = token.index;
  if (start > 0 && skillBoundary.test(body[start - 1]!)) return;
  const probe = body.slice(0, start).replace(/[/$]/g, ' ') + '/x';
  const native = !!extractNativeSkillCommand(probe, ['x']);
  if (!native && (symbol === '$' || !extractSkillInvocations(probe, ['x']).length)) return;
  return { start, symbol, native, query: token[2]!.toLowerCase() };
}

type SkillChoice = Skill | NativeSkill;

function choiceKey(choice: SkillChoice | Agent | ListChoice) {
  if ('list' in choice) return 'list:' + choice.list.id;
  return 'command' in choice ? 'native:' + choice.command.toLowerCase() : choice.id;
}

function rank(skill: SkillChoice, term: string) {
  const fields = 'command' in skill
    ? [skill.command, skill.command.split(':').at(-1), skill.name, skill.description, skill.plugin]
    : [skill.slug, skill.name, skill.description];
  let best = Infinity;
  for (const [i, field] of fields.entries()) {
    if (!field) continue;
    const value = field.toLowerCase();
    const score = value === term ? 0 : value.startsWith(term) ? 2 : value.includes(term) ? 4 : Infinity;
    best = Math.min(best, score + (i === 0 ? 0 : 1));
  }
  return best;
}

export function filterSkills<T extends SkillChoice>(skills: T[], query: string) {
  if (!query) return skills;
  const term = query.toLowerCase();
  return skills.map(skill => ({ skill, score: rank(skill, term) })).filter(row => row.score < Infinity)
    .sort((a, b) => a.score - b.score).map(row => row.skill);
}

function nativeMatchesFor(token: ReturnType<typeof skillAt>, skills: NativeSkillItem[], slugs: Map<string, string>) {
  if (!token?.native) return [];
  const choices = skills.flatMap(({ command, targets }) => {
    if (token.symbol === '/' && slugs.has(command.toLowerCase())) return [];
    const variants = targets.filter(t => token.symbol === '/' || t.syntax === 'dollar').map(t => t.skill);
    return variants.length > 1 ? filterSkills(variants, token.query).slice(0, 1) : variants;
  });
  return filterSkills(choices, token.query);
}

function nativePreview(body: string, skills: NativeSkillItem[], targetCount: number) {
  if (!/[/$]/.test(body)) return '';
  const commands = new Map<Agent, { names: string[]; pi: boolean }>();
  for (const { command, targets } of skills) {
    for (const { agent, syntax } of targets) {
      const list = commands.get(agent) ?? { names: [], pi: syntax === 'pi_skill' };
      list.names.push(command);
      if (list.pi) list.names.push('skill:' + command);
      commands.set(agent, list);
    }
  }
  const calls = new Map<string, string[]>();
  for (const [agent, { names, pi }] of commands) {
    const match = extractNativeSkillCommand(body, names);
    if (!match) continue;
    const command = pi ? match.command.replace(/^skill:/i, '') : match.command;
    const handles = calls.get(command) ?? [];
    handles.push('@' + agent.handle);
    calls.set(command, handles);
  }
  return [...calls].map(([command, handles]) =>
    '/' + command + (handles.length < targetCount ? '（' + handles.join('、') + '）' : '')).join('、');
}

const sourceLabels = { runtime: '运行时', project: '项目', user: '用户', plugin: '插件', shared: '共享', builtin: '内置' };

export function SkillSuggestions({ listId, skills, nativeSkills, selected, onSelect, onRefreshNativeSkills, loading }: {
  listId: string; skills: Skill[]; nativeSkills: NativeSkill[]; selected: number; onSelect: (skill: SkillChoice) => void;
  onRefreshNativeSkills?: () => void; loading: boolean;
}) {
  const refresh = onRefreshNativeSkills && <button type="button" tabIndex={-1} title="刷新原生技能" disabled={loading}
    onMouseDown={e => e.preventDefault()} onClick={onRefreshNativeSkills}>
    <RefreshCw size={12} />{loading ? '刷新中…' : nativeSkills.length ? '刷新' : '刷新原生技能'}
  </button>;
  return <div role="listbox" id={listId} aria-label="选择要调用的技能包" className="suggestions skill-suggestions">
    {nativeSkills.length > 0 && <div className="skill-group-heading">
      <span>工具原生技能</span>{refresh}
    </div>}
    {nativeSkills.map((skill, i) => <button type="button" tabIndex={-1} key={choiceKey(skill)} id={listId + i}
      role="option" aria-selected={i === selected} onMouseDown={e => e.preventDefault()} onClick={() => onSelect(skill)}>
      <Terminal size={18} />
      <span className="skill-option">
        <span><strong title={'/' + skill.command}>/{skill.command}</strong>
          <small className="skill-source">{skill.plugin || sourceLabels[skill.source]}</small></span>
        {skill.description && <small className="muted" title={skill.description}>{skill.description}</small>}
      </span>
    </button>)}
    {skills.length > 0 && <div className="skill-group-heading">
      <span>Atline 技能包</span>{!nativeSkills.length && refresh}
    </div>}
    {skills.map((skill, i) => <button type="button" tabIndex={-1} key={skill.id} id={listId + (nativeSkills.length + i)}
      role="option" aria-selected={nativeSkills.length + i === selected} onMouseDown={e => e.preventDefault()} onClick={() => onSelect(skill)}>
      <Sparkles size={18} />
      <span className="skill-option">
        <span><strong>{skill.name}</strong><code className="muted">/{skill.slug}</code></span>
        {skill.description && <small className="muted">{skill.description}</small>}
      </span>
      {skill.sourceMissing && <small className="skill-warning">文件缺失</small>}
    </button>)}
  </div>;
}

function scrollToSuggestion(element: HTMLElement | null) {
  element?.scrollIntoView?.({ block: 'nearest' });
}

export function useComposerPicker({
  body, setBody, disabled, skills, agents, lists, priorityAgentIds, priorityListId,
  nativeSkills, onRefreshNativeSkills, loading, targetCount = 1,
}: {
  body: string; setBody: (value: string) => void; disabled: boolean; skills: Skill[];
  agents?: Agent[]; lists?: AgentList[]; priorityAgentIds?: string[]; priorityListId?: string;
  nativeSkills: NativeSkillItem[]; onRefreshNativeSkills: () => void; loading: boolean; targetCount?: number;
}) {
  const input = useDraftInput(body);
  const listId = useId();
  const [cursor, setCursor] = useState(-1);
  const [selected, setSelected] = useState<string>();
  const [openListId, setOpenListId] = useState<string>();
  const [submenuIndex, setSubmenuIndex] = useState<number | null>(null);
  const caretAfterEdit = useRef<number | null>(null);
  const editing = cursor >= 0 && !disabled;
  const mention = editing && agents ? mentionAt(body, cursor) : undefined;
  const token = editing && !mention && (skills.length > 0 || nativeSkills.length > 0)
    ? skillAt(body, cursor, nativeSkills.some(s => s.targets.some(t => t.syntax === 'dollar'))) : undefined;
  const activeAgents = mention && agents ? agents.filter(a => a.lifecycleStatus !== 'archived') : [];
  const listChoices = mention && lists?.length ? matchingLists(lists, activeAgents, mention.query, priorityListId) : [];
  const openList = mention && openListId ? listChoices.find(choice => choice.list.id === openListId) : undefined;
  const people = mention ? activeAgents.filter(agentNameMatcher(mention.query)) : [];
  if (priorityAgentIds?.length && people.length > 1) {
    const members = new Set(priorityAgentIds);
    people.sort((a, b) => Number(members.has(b.id)) - Number(members.has(a.id)));
  }
  const slugs = new Map(skills.map(s => [s.slug.toLowerCase(), s.id]));
  const invokedSlugs = extractSkillInvocations(body, slugs.keys());
  const invoked = invokedSlugs.map(slug => '/' + slug).join('、');
  const available = nativeSkills.flatMap(skill => {
    const command = skill.command.toLowerCase();
    const id = slugs.get(command);
    if (!id) return [skill];
    if (invokedSlugs.includes(command)) return [];
    const targets = skill.targets.filter(t => !t.agent.skillIds.includes(id));
    return targets.length ? [{ ...targets[0]!.skill, targets }] : [];
  });
  const nativeInvoked = nativePreview(body, available, targetCount);
  const nativeMatches = nativeMatchesFor(token, available, slugs);
  const zMatches = token?.symbol === '/' ? filterSkills(skills, token.query) : [];
  const matches = [...nativeMatches, ...zMatches];
  const choices = mention ? [...listChoices, ...people] : matches;
  const count = choices.length;
  const best = token?.query && nativeMatches[0] && zMatches[0]
    && rank(zMatches[0], token.query) < rank(nativeMatches[0], token.query) ? nativeMatches.length : 0;
  const selectedIndex = selected === undefined ? -1 : choices.findIndex(choice => choiceKey(choice) === selected);
  const active = selectedIndex < 0 ? best : selectedIndex;
  const emptyNative = editing && targetCount > 0 && !nativeMatches.length && body[cursor - 1] === '/'
    && (token ?? skillAt(body, cursor))?.native;

  useLayoutEffect(() => {
    if (count) scrollToSuggestion(document.getElementById(listId + active));
  }, [active, count, listId]);

  useLayoutEffect(() => {
    const field = input.current!;
    if (caretAfterEdit.current !== null) {
      field.focus();
      field.setSelectionRange(caretAfterEdit.current, caretAfterEdit.current);
      caretAfterEdit.current = null;
    }
  }, [body, cursor, input]);

  function closeSubmenu() {
    setOpenListId(undefined);
    setSubmenuIndex(null);
  }

  function dismiss() {
    setCursor(-1);
    closeSubmenu();
  }

  function insert(start: number, end: number, value: string) {
    const caret = start + value.length;
    caretAfterEdit.current = caret;
    setBody(body.slice(0, start) + value + body.slice(end));
    setCursor(caret);
    setSelected(undefined);
    closeSubmenu();
  }

  function trigger(symbol: '@' | '/') {
    const { selectionStart: start, selectionEnd: end } = input.current!;
    const boundary = symbol === '@' ? /[\w@+%-]/ : /[\p{L}\p{N}_@+%#./\\?&=:$-]/u;
    insert(start, end, start > 0 && boundary.test(body[start - 1]!) ? ' ' + symbol : symbol);
  }

  function selectList({ members }: ListChoice) {
    if (!mention || !agents) return;
    const draft = body.slice(0, mention.start) + ' ' + body.slice(cursor);
    const handles = indexAgentHandles(agents);
    const mentioned = new Set(extractMentions(draft, handles.keys()).map(handle => handles.get(handle)!.id));
    const remaining = members.filter(agent => !mentioned.has(agent.id));
    insert(mention.start, cursor, remaining.map(agent => '@' + agent.handle + ' ').join(''));
  }

  function selectAgent(agent: Agent) {
    if (mention) insert(mention.start, cursor, '@' + agent.handle + ' ');
  }

  function selectSkill(skill: SkillChoice) {
    if (token) insert(token.start, cursor, ('command' in skill ? token.symbol + skill.command : '/' + skill.slug) + ' ');
  }

  function handleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return true;
    const choice = choices[active];
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (event.key === 'Escape' && (count || emptyNative || (loading && skillAt(body, cursor, true)))) dismiss();
    else if (!choice) return false;
    else if (openList && submenuIndex !== null) {
      const { members } = openList;
      if (step) setSubmenuIndex((submenuIndex + step + members.length) % members.length);
      else if (event.key === 'Enter') selectAgent(members[submenuIndex] ?? members[0]!);
      else if (event.key === 'ArrowLeft') closeSubmenu();
      else return false;
    } else if (event.key === 'ArrowRight' && 'list' in choice) {
      setOpenListId(choice.list.id);
      setSubmenuIndex(0);
    } else if (step) {
      closeSubmenu();
      setSelected(choiceKey(choices[(active + step + count) % count]!));
    } else if (event.key === 'Enter') {
      if ('list' in choice) selectList(choice);
      else if ('handle' in choice) selectAgent(choice);
      else selectSkill(choice);
    } else return false;
    event.preventDefault();
    return true;
  }

  const fieldProps: TextareaHTMLAttributes<HTMLTextAreaElement> = {
    'aria-autocomplete': 'list',
    'aria-controls': count ? listId : undefined,
    'aria-activedescendant': count ? listId + active : undefined,
    onChange: e => {
      setBody(e.target.value);
      setCursor(e.target.selectionStart);
      setSelected(undefined);
      closeSubmenu();
    },
    onSelect: e => {
      const next = e.currentTarget.selectionStart;
      if (next !== cursor) { setCursor(next); closeSubmenu(); }
    },
    onBlur: dismiss,
  };
  const suggestions = mention && count ? <div className="mention-picker" onMouseLeave={closeSubmenu}>
    <div role="listbox" id={listId} aria-label="选择要通知的 Agent" className="suggestions mention-main">
      {listChoices.length > 0 && <div className="mention-group-heading">列表</div>}
      {listChoices.map((choice, i) => <button type="button" tabIndex={-1} key={choiceKey(choice)} id={listId + i}
        role="option" aria-selected={i === active} onMouseDown={e => e.preventDefault()} onClick={() => selectList(choice)}
        onMouseEnter={() => { setOpenListId(choice.list.id); setSubmenuIndex(null); }}
        data-submenu-open={openList?.list.id === choice.list.id ? 'true' : undefined}
        title={choice.list.name + '：' + choice.members.map(a => a.displayName).join('、')}>
        <Users className="mention-list-icon" size={30} /><strong>{choice.list.name}</strong>
        <span className="muted">{choice.members.length} 位 Agent</span>
        <ChevronRight size={14} className="mention-list-chevron" aria-hidden="true" />
      </button>)}
      {listChoices.length > 0 && people.length > 0 && <div className="mention-group-heading">Agent</div>}
      {people.map((a, i) => <button type="button" tabIndex={-1} key={a.id} id={listId + (listChoices.length + i)}
        role="option" aria-selected={listChoices.length + i === active} onMouseEnter={closeSubmenu}
        onMouseDown={e => e.preventDefault()} onClick={() => selectAgent(a)}>
        <Avatar avatar={a.avatar} size={30} /><strong>{a.displayName}</strong><span className="muted">@{a.handle}</span>
      </button>)}
    </div>
    {openList && <div className="mention-submenu-wrap" onMouseDown={e => e.preventDefault()}>
      <div role="menu" aria-label={openList.list.name + ' 成员'} className="suggestions mention-submenu">
        <div className="mention-group-heading">
          <span>{openList.list.name}</span><span className="muted">{openList.members.length} 位</span>
        </div>
        {openList.members.map((member, i) => <button type="button" tabIndex={-1} key={member.id} role="menuitem"
          ref={submenuIndex === i ? scrollToSuggestion : undefined} data-active={submenuIndex === i ? 'true' : undefined}
          onMouseEnter={() => setSubmenuIndex(null)} onClick={() => selectAgent(member)}>
          <Avatar avatar={member.avatar} size={28} /><strong>{member.displayName}</strong>
          <span className="muted">@{member.handle}</span>
        </button>)}
      </div>
    </div>}
  </div> : matches.length > 0 && <SkillSuggestions listId={listId} skills={zMatches} nativeSkills={nativeMatches}
    selected={active} onSelect={selectSkill} loading={loading}
    onRefreshNativeSkills={nativeMatches.length || emptyNative ? onRefreshNativeSkills : undefined} />;
  const buttons = <>
    {agents && <button type="button" className="icon-btn" title="提及 Agent" aria-label="提及 Agent"
      disabled={disabled} onClick={() => trigger('@')}><AtSign size={19} /></button>}
    <button type="button" className="icon-btn" title="调用技能包" aria-label="调用技能包"
      disabled={disabled} onClick={() => trigger('/')}><Sparkles size={19} /></button>
    {emptyNative && !matches.length && <button type="button" className="icon-btn" title="刷新原生技能" aria-label="刷新原生技能"
      disabled={loading} onMouseDown={e => e.preventDefault()} onClick={onRefreshNativeSkills}><RefreshCw size={17} /></button>}
  </>;
  return { input, fieldProps, handleKey, suggestions, buttons, invoked, nativeInvoked, dismiss };
}

export interface ComposerUploads {
  files: Pick<Attachment, 'id' | 'originalName' | 'mimeType' | 'isImage' | 'url'>[];
  uploading: number;
}

export function useComposerFiles(disabled: boolean, setError: (error: string) => void, draft?: {
  state: ComposerUploads;
  update: (edit: (current: ComposerUploads) => Partial<ComposerUploads>) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [local, setLocal] = useState<ComposerUploads>({ files: [], uploading: 0 });
  const { files, uploading } = draft?.state ?? local;
  const update = draft?.update ?? (edit => setLocal(current => ({ ...current, ...edit(current) })));

  async function upload(list: File[]) {
    if (disabled || !list.length) return;
    setError('');
    update(current => ({ uploading: current.uploading + 1 }));
    try {
      for (const file of list) {
        const data = new FormData();
        data.append('file', file);
        try {
          const item = await api<Attachment>('/api/uploads', { method: 'POST', body: data });
          update(current => ({ files: [...current.files, item] }));
        } catch (e) { setError(file.name + ' 上传失败。' + errorText(e)); }
      }
    } finally { update(current => ({ uploading: current.uploading - 1 })); }
  }

  const previews = files.length > 0 && <ul className="file-previews">{files.map(file => <li key={file.id}>
    {canPreview(file) ? <img src={file.url} alt={file.originalName} /> : <><FileText size={16} /><span>{file.originalName}</span></>}
    <button type="button" className="icon-btn" disabled={disabled} aria-label={'移除 ' + file.originalName}
      onClick={() => update(current => ({ files: current.files.filter(f => f.id !== file.id) }))}><X size={16} /></button>
  </li>)}</ul>;
  const uploadButton = <>
    <input hidden type="file" multiple ref={picker} disabled={disabled} aria-label="选择文件" onChange={event => {
      void upload(Array.from(event.target.files ?? []));
      event.target.value = '';
    }} />
    <button type="button" className="icon-btn" title="上传图片或文件" aria-label="上传图片或文件"
      disabled={disabled} onClick={() => picker.current?.click()}><Paperclip size={19} /></button>
  </>;
  return { files, upload, uploading, previews, uploadButton, clearFiles: () => update(() => ({ files: [] })) };
}

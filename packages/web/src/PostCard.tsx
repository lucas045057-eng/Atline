import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Agent, AgentList, AgentRun, Comment, HumanProfile, Post, Skill, SseEvent } from '@z/shared';
import { ChevronDown, MessageCircle, Square } from 'lucide-react';
import { post as send } from './api';
import { ApprovalCard } from './ApprovalCard';
import { Attachments } from './Attachments';
import { BookmarkButton } from './BookmarkButton';
import { Evidence } from './Evidence';
import { Markdown } from './Markdown';
import { Link } from './navigation';
import { PostComposer } from './PostComposer';
import { isLiveRun } from './realtime';
import { agentToolLabel, Avatar, DELETED_AGENT_NAME, DeletedAgentAvatar, LiveAvatar, Status, Timestamp } from './ui';
import { useCardAction } from './useCardAction';
import { useSeenNotification } from './useSeen';
import './moment.css';

type PostCardProps = {
  post: Post;
  agents: Agent[];
  lists?: AgentList[];
  skills?: Skill[];
  human: HumanProfile;
  runLogs: Record<string, string>;
  expandComments?: boolean;
  onEvent: (event: SseEvent) => void;
};

type ReplyTarget = { kind: 'post' } | { kind: 'comment'; id: string };

function RunProgress({ run, log, agent, onEvent }: {
  run: AgentRun; log: string; agent?: Agent; onEvent: PostCardProps['onEvent'];
}) {
  const { pending, error, execute } = useCardAction();
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLPreElement>(null);
  const following = useRef(true);
  useEffect(() => {
    if (panel.current && following.current) panel.current.scrollTop = panel.current.scrollHeight;
  }, [open, log]);

  return (
    <section className="moment-run">
      <div className="moment-run-controls">
        <button type="button" aria-expanded={open} onClick={() => {
          following.current = true;
          setOpen(!open);
        }}>
          <i />
          <span>{agent && <b>{agent.displayName} · {agentToolLabel(agent)} </b>}
            {run.status === 'queued' ? '排队中…' : run.status === 'awaiting_approval'
              ? '等待审批' : '正在执行：' + (run.currentStep || '准备中…')}
          </span>
          <span>{open ? '收起日志' : '查看日志'}<ChevronDown size={14} /></span>
        </button>
        <button type="button" className="btn danger" disabled={pending} onClick={() => execute(async () => {
          const data = await send<AgentRun>('/api/runs/' + encodeURIComponent(run.id) + '/stop');
          onEvent({ type: 'run.status', data });
        })}><Square size={12} />{pending ? '中止中…' : '中止'}</button>
      </div>
      {open && <pre ref={panel} tabIndex={0} onScroll={({ currentTarget: box }) => {
        following.current = box.scrollHeight - box.scrollTop - box.clientHeight < 20;
      }}>{log || '暂时没有日志'}</pre>}
      {error && <p role="alert" className="error">{error}</p>}
    </section>
  );
}

function AgentReply({ body, agents }: { body: string; agents: Agent[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [canFold, setCanFold] = useState(false);
  useLayoutEffect(() => {
    if (open) return;
    const node = box.current!;
    const measure = () => setCanFold(node.clientHeight
      ? node.scrollHeight > node.clientHeight + 1 : body.length > 240 || body.split('\n', 7).length > 6);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [body, open]);
  return <>
    <div ref={box} className={open ? undefined : 'moment-folded'} onFocus={event => {
      if (canFold && event.target.getBoundingClientRect().bottom > event.currentTarget.getBoundingClientRect().bottom) {
        setOpen(true);
      }
    }}>
      <Markdown body={body} agents={agents} />
    </div>
    {canFold && <button type="button" className="moment-fold-toggle" aria-expanded={open}
      onClick={() => setOpen(!open)}>{open ? '收起' : '展开全文'}</button>}
  </>;
}

function VisibilityButton({ comment, onEvent }: { comment: Comment; onEvent: PostCardProps['onEvent'] }) {
  const { pending, error, execute } = useCardAction();
  return <>
    <button type="button" disabled={pending} className="moment-visibility" onClick={() => execute(async () => {
      const data = await send<Comment>('/api/comments/' + encodeURIComponent(comment.id) + '/hidden',
        { isHidden: !comment.isHidden });
      onEvent({ type: 'comment.updated', data });
    })}>{comment.isHidden ? '显示' : '隐藏'}</button>
    {error && <span role="alert" className="error">{error}</span>}
  </>;
}

function orderCommentThreads(comments: ReadonlyMap<string, Comment>, expanded: boolean) {
  const rows = [...comments.values()];
  if (expanded) rows.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

  const children = new Map<string, Comment[]>();
  for (const comment of rows) {
    const parent = comment.parentCommentId;
    if (!parent) continue;
    const replies = children.get(parent);
    if (replies) replies.push(comment);
    else children.set(parent, [comment]);
  }

  const ordered: { comment: Comment; threadRootId: string }[] = [];
  const visited = new Set<string>();
  function appendThread(root: Comment) {
    const stack = [root];
    while (stack.length) {
      const comment = stack.pop()!;
      if (visited.has(comment.id)) continue;
      visited.add(comment.id);
      ordered.push({ comment, threadRootId: root.id });
      const replies = children.get(comment.id) ?? [];
      for (let i = replies.length - 1; i >= 0; i--) stack.push(replies[i]!);
    }
  }

  if (expanded) {
    for (const row of rows) {
      if (!row.parentCommentId || !comments.has(row.parentCommentId)) appendThread(row);
    }
    for (const row of rows) if (!visited.has(row.id)) appendThread(row);
  } else {
    for (const comment of rows) {
      if (comment.approvalRequests.some(approval => approval.status === 'pending')) {
        ordered.push({ comment, threadRootId: comment.id });
      }
    }
  }

  return ordered.map(({ comment, threadRootId }, i) => ({
    comment, threadRootId,
    connectsUp: ordered[i - 1]?.threadRootId === threadRootId,
    connectsDown: ordered[i + 1]?.threadRootId === threadRootId,
    replyCount: children.get(comment.id)?.length ?? 0,
  }));
}

function CommentHeader({ comment, children, onEvent }: {
  comment: Comment; children: ReactNode; onEvent: PostCardProps['onEvent'];
}) {
  const seen = useSeenNotification(comment.unreadKey, onEvent);
  return <header ref={seen}>
    {comment.unreadKey && <span className="moment-unread" role="img" aria-label="未读评论" />}
    {children}
  </header>;
}

function Content({ message, agents, onEvent, visible = true }: Pick<PostCardProps, 'agents' | 'onEvent'> & {
  message: Post | Comment; visible?: boolean;
}) {
  return <>
    {visible && message.body && ('postId' in message && message.authorType === 'agent'
      ? <AgentReply body={message.body} agents={agents} />
      : <Markdown body={message.body} agents={agents} />)}
    {visible && <Attachments attachments={message.attachments} />}
    {visible && <Evidence evidence={message.evidence} />}
    {message.approvalRequests.map(approval => (visible || approval.status === 'pending') && (
      <ApprovalCard key={approval.id} approval={approval} onEvent={onEvent} />
    ))}
  </>;
}

export function PostCard({ post, agents, lists, skills, human, runLogs, onEvent, expandComments = false }: PostCardProps) {
  const seen = useSeenNotification(post.unreadKey, onEvent);
  const [expanded, setExpanded] = useState(expandComments);
  const [target, setTarget] = useState('');
  useEffect(() => {
    if (!expandComments) return;
    function jump() {
      if (!location.hash.startsWith('#comment-')) return;
      setExpanded(true);
      setTarget(location.hash.slice(1));
    }
    jump();
    window.addEventListener('popstate', jump);
    window.addEventListener('hashchange', jump);
    return () => {
      window.removeEventListener('popstate', jump);
      window.removeEventListener('hashchange', jump);
    };
  }, [expandComments]);
  useLayoutEffect(() => {
    if (!target || !expanded) return;
    document.getElementById(target)?.scrollIntoView?.({ block: 'center' });
    setTarget('');
  }, [target, expanded]);
  const [reply, setReply] = useState<ReplyTarget | undefined>(
    expandComments && !post.comments.length ? { kind: 'post' } : undefined,
  );
  const replyingToPost = reply?.kind === 'post';
  const parentCommentId = reply?.kind === 'comment' ? reply.id : undefined;
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  const comments = new Map(post.comments.map(comment => [comment.id, comment]));
  const rows = orderCommentThreads(comments, expanded);

  function author(message: Post | Comment) {
    return message.authorAgentId ? byId.get(message.authorAgentId) ?? message.authorAgent : null;
  }
  const agent = post.authorType === 'agent' ? author(post) : null;
  const parentComment = parentCommentId ? comments.get(parentCommentId) : undefined;
  const replyTarget = parentComment?.authorType === 'agent' ? parentComment : post;
  const replyAgent = replyTarget.authorType === 'agent' && replyTarget.authorAgentId
    ? byId.get(replyTarget.authorAgentId) : undefined;
  const profile = post.authorType === 'human' ? human : agent;
  const byline = <>
    <span className="moment-portrait">
      {agent ? <LiveAvatar avatar={agent.avatar} status={agent.runtimeStatus} size={40} />
        : profile ? <Avatar avatar={profile.avatar} /> : <DeletedAgentAvatar size={40} />}
    </span>
    <strong className="truncate">{profile?.displayName ?? DELETED_AGENT_NAME}</strong>
    {post.category === 'memo' && <span className="moment-memo">备忘</span>}
  </>;
  const composer = <PostComposer agents={agents} lists={lists} skills={skills} postId={post.id}
    parentCommentId={parentCommentId} replyTo={replyAgent?.handle} onEvent={onEvent} onSent={() => setReply(undefined)} />;

  return (
    <article className="moment" id={'post-' + post.id}>
      <header className="moment-heading" ref={seen}>
        {agent ? <Link className="moment-byline" href={'/agents/' + encodeURIComponent(agent.id)}
          title={agent.displayName + ' · @' + agent.handle + ' · ' + agentToolLabel(agent)}>{byline}</Link>
          : <span className="moment-byline">{byline}</span>}
        <div className="moment-meta">
          {post.unreadKey && <span className="moment-unread" role="img" aria-label="未读动态" />}
          {agent && agent.runtimeStatus !== 'idle' && <Status status={agent.runtimeStatus} />}
          <Link href={'/posts/' + encodeURIComponent(post.id)}>
            <Timestamp iso={post.createdAt} /><span className="sr-only">，查看动态详情</span>
          </Link>
        </div>
      </header>
      <Content message={post} agents={agents} onEvent={onEvent} />
      {post.activeRuns.filter(isLiveRun).map(run =>
        <RunProgress key={run.id} run={run} agent={byId.get(run.agentId)}
          log={runLogs[run.id] ?? run.logTail} onEvent={onEvent} />)}
      <footer className="moment-footer">
        <button type="button" aria-expanded={expanded} onClick={() => {
          setExpanded(!expanded);
          setReply(!expanded && !post.comments.length ? { kind: 'post' } : undefined);
        }}>
          <MessageCircle size={17} />评论 {post.comments.length}
          {!expanded && post.comments.some(comment => comment.unreadKey) &&
            <span className="moment-unread" role="img" aria-label="有未读评论" />}
        </button>
        {replyingToPost && <button type="button" onClick={() => {
          setReply(undefined);
          if (!post.comments.length) setExpanded(false);
        }}>取消回复</button>}
        <BookmarkButton targetType="post" targetId={post.id} isBookmarked={post.isBookmarked} onEvent={onEvent} />
      </footer>
      {expanded && !replyingToPost && post.comments.length > 0 && (
        <button type="button" className="moment-reply-trigger" aria-label="写回复" onClick={() => setReply({ kind: 'post' })}>
          <Avatar avatar={human.avatar} size={36} />
          <span className="moment-reply-placeholder">发布你的回复</span>
          <span className="moment-reply-pill">回复</span>
        </button>
      )}
      {replyingToPost && <div className="moment-reply-row"><Avatar avatar={human.avatar} size={36} />{composer}</div>}
      {rows.length > 0 && <section className={expanded ? 'moment-thread' : 'moment-pending'}
        aria-label={expanded ? '评论区' : '待审批请求'}>
        {rows.map(({ comment, connectsDown, connectsUp, replyCount }) => {
          const isAgent = comment.authorType === 'agent';
          const writer = isAgent ? author(comment) : null;
          const parent = comment.parentCommentId && comments.get(comment.parentCommentId);
          const hidden = isAgent && comment.isHidden;
          const visible = expanded && !hidden;
          const replying = parentCommentId === comment.id;
          const name = isAgent ? writer?.displayName ?? DELETED_AGENT_NAME : human.displayName;
          const handle = isAgent ? writer?.handle : human.handle?.replace(/^@/, '');
          return <div key={comment.id} id={'comment-' + comment.id}
            className={'moment-comment' + (connectsUp ? ' connects-up' : '') + (connectsDown ? ' connects-down' : '')}>
            <div className="moment-comment-rail">
              {visible && writer ? (
                <Link href={'/agents/' + encodeURIComponent(writer.id)} tabIndex={-1} aria-hidden="true" className="moment-comment-avatar">
                  <LiveAvatar avatar={writer.avatar} status={writer.runtimeStatus} size={36} />
                </Link>
              ) : (
                <span className={'moment-comment-avatar' + (expanded && hidden ? ' muted-avatar' : '')}>
                  {isAgent && !writer ? <DeletedAgentAvatar size={visible ? 36 : 28} />
                    : <Avatar avatar={writer ? writer.avatar : human.avatar} size={visible ? 36 : 28} />}
                </span>
              )}
              {connectsDown && <span className="moment-thread-line" aria-hidden="true" />}
            </div>
            {!expanded ? <p className="moment-context">来自 {name} 的待审批请求</p> : hidden ? (
              <header className="moment-hidden">
                <span className="truncate">已隐藏 {name} 的一条回复</span> · <VisibilityButton comment={comment} onEvent={onEvent} />
              </header>
            ) : <CommentHeader comment={comment} onEvent={onEvent}>
              <span className="moment-comment-meta">
                {writer ? <Link href={'/agents/' + encodeURIComponent(writer.id)} className="moment-comment-author">{name}</Link>
                  : isAgent ? <span className="moment-comment-author">{DELETED_AGENT_NAME}</span>
                  : <strong className="moment-comment-author">{name}</strong>}
                {handle && <span className="moment-comment-handle" title={'@' + handle}>@{handle}</span>}
                <span aria-hidden="true">·</span>
                <Timestamp iso={comment.createdAt} />
              </span>
              {isAgent && <VisibilityButton comment={comment} onEvent={onEvent} />}
            </CommentHeader>}
            <div className="moment-comment-body">
              {visible && parent && <p className="moment-reply-to">回复 <span>
                {parent.authorType === 'human' ? human.displayName : author(parent)?.displayName ?? DELETED_AGENT_NAME}
              </span></p>}
              <Content visible={visible} message={comment} agents={agents} onEvent={onEvent} />
              {visible && <div className="moment-comment-actions">
                <button type="button" className="moment-comment-reply" aria-expanded={replying}
                  aria-label={replying ? '取消回复' : '回复'}
                  onClick={() => setReply(replying ? undefined : { kind: 'comment', id: comment.id })}>
                  <MessageCircle size={15} aria-hidden="true" />
                  <span>{replying ? '取消回复' : '回复'}</span>
                  {!replying && replyCount > 0 && <span className="moment-reply-count" aria-hidden="true">{replyCount}</span>}
                </button>
                <BookmarkButton targetType="comment" targetId={comment.id} isBookmarked={comment.isBookmarked} onEvent={onEvent} />
              </div>}
              {visible && replying && <div className="moment-reply-row"><Avatar avatar={human.avatar} size={32} />{composer}</div>}
            </div>
          </div>;
        })}
      </section>}
    </article>
  );
}

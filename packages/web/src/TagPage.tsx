import type { ReactNode } from 'react';
import type { Agent, AgentList, Skill, SseEvent } from '@z/shared';
import { ChevronLeft } from 'lucide-react';
import { Link, returnToFeed } from './navigation';
import { PostComposer } from './PostComposer';
import './lists.css';

interface Props {
  tag: string;
  agents: Agent[];
  lists?: AgentList[];
  skills?: Skill[];
  onEvent: (event: SseEvent) => void;
  children?: ReactNode;
}

export function TagPage({ tag, agents, lists, skills, onEvent, children }: Props) {
  return <>
    <div className="back-row">
      <Link back href={returnToFeed()} className="btn back-link"><ChevronLeft size={17} />返回</Link>
    </div>
    <section className="feed-sheet topic-header">
      <h1><span>#</span>{tag}</h1>
      <PostComposer key={tag} agents={agents} lists={lists} skills={skills} initialBody={'#' + tag + ' '} onEvent={onEvent} />
    </section>
    {children}
  </>;
}

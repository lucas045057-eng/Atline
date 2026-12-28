import { useLayoutEffect, useRef, useState } from 'react';

export interface GlassTabItem<T extends string> {
  id: T;
  label: string;
  count?: number;
}

export function GlassTabs<T extends string>({ label, items, value, onChange }: {
  label: string;
  items: readonly GlassTabItem<T>[];
  value: T;
  onChange: (value: T) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const lens = useRef<HTMLSpanElement>(null);
  const previous = useRef(value);
  const [moving, setMoving] = useState(false);

  useLayoutEffect(() => {
    const buttons = track.current!.querySelectorAll('button');
    const active = buttons[items.findIndex(item => item.id === value)];
    const indicator = lens.current!;
    function measure() {
      if (!active?.offsetWidth) return;
      indicator.style.transform = 'translateX(' + active.offsetLeft + 'px)';
      indicator.style.width = active.offsetWidth + 'px';
    }
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    buttons.forEach(button => observer.observe(button));
    return () => observer.disconnect();
  }, [items, value]);

  useLayoutEffect(() => {
    if (previous.current === value) return;
    previous.current = value;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setMoving(false);
      return;
    }
    setMoving(true);
    const timer = window.setTimeout(() => setMoving(false), 260);
    return () => window.clearTimeout(timer);
  }, [value]);

  return <div ref={track} role="tablist" aria-label={label}
    className="glass-tabs">
    <span ref={lens} className={'glass-tabs-lens' + (moving ? ' moving' : '')} aria-hidden="true" />
    {items.map((item, index) => {
      const active = item.id === value;
      return <button type="button" role="tab" key={item.id} aria-selected={active} tabIndex={active ? 0 : -1}
        onClick={() => onChange(item.id)} onKeyDown={event => {
          let next: number;
          switch (event.key) {
            case 'ArrowLeft': next = (index + items.length - 1) % items.length; break;
            case 'ArrowRight': next = (index + 1) % items.length; break;
            case 'Home': next = 0; break;
            case 'End': next = items.length - 1; break;
            default: return;
          }
          event.preventDefault();
          onChange(items[next]!.id);
          track.current!.querySelectorAll('button')[next]?.focus();
        }}>
        {item.label} {item.count !== undefined && item.count > 0 && <span className="glass-tabs-count">{item.count}</span>}
      </button>;
    })}
  </div>;
}

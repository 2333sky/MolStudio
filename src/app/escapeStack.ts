import { useEffect, useRef } from 'react';

/**
 * Layered Escape handling (plan §16.6): completions → popovers/context menu →
 * measure picks → pick mode → hover preview. Each transient layer pushes a
 * handler and only the top-most handler runs on Escape.
 */
type Handler = () => void;

interface Entry {
  id: number;
  run: Handler;
}

const stack: Entry[] = [];
let seq = 0;
let installed = false;

export function installEscapeStack(): () => void {
  if (installed) return () => undefined;
  installed = true;
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    const top = stack[stack.length - 1];
    if (!top) return;
    event.preventDefault();
    event.stopPropagation();
    top.run();
  };
  window.addEventListener('keydown', onKeyDown);
  return () => {
    window.removeEventListener('keydown', onKeyDown);
    installed = false;
  };
}

export function useEscapeLayer(active: boolean, handler: () => void): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!active) return undefined;
    const entry: Entry = { id: ++seq, run: () => handlerRef.current() };
    stack.push(entry);
    return () => {
      const index = stack.findIndex((item) => item.id === entry.id);
      if (index >= 0) stack.splice(index, 1);
    };
  }, [active]);
}

/** Pushes a handler without a React lifecycle; returns a disposer. */
export function pushEscapeHandler(handler: Handler): () => void {
  const entry: Entry = { id: ++seq, run: handler };
  stack.push(entry);
  return () => {
    const index = stack.findIndex((item) => item.id === entry.id);
    if (index >= 0) stack.splice(index, 1);
  };
}

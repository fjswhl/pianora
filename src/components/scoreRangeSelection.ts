import { useRef, useState, type MouseEvent, type PointerEvent } from 'react';

type Range = { anchor: number; end: number };
type Gesture = { id: number; anchor: number; x: number; y: number; dragged: boolean; prior: Range | null };

function hitBar(panel: HTMLElement, x: number, y: number) {
  for (const element of document.elementsFromPoint(x, y)) {
    if (element.hasAttribute('data-occurrence') && panel.contains(element)) {
      return Number(element.getAttribute('data-occurrence'));
    }
  }
  return null;
}

export function useScoreRangeSelection(enabled: boolean, current: number) {
  const [pinned, pin] = useState<number | null>(null);
  const [range, setRange] = useState<Range | null>(null);
  const [tapMode, setTapMode] = useState(false);
  const nextEnd = useRef(false);
  const gesture = useRef<Gesture | null>(null);
  const suppressClick = useRef(false);

  function clear() {
    gesture.current = null;
    nextEnd.current = false;
    pin(null);
    setTapMode(false);
    setRange(null);
  }

  function pick(index: number) {
    if (nextEnd.current && range) setRange({ anchor: range.anchor, end: index });
    else setRange({ anchor: index, end: index });
    nextEnd.current = !nextEnd.current;
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (!enabled || !event.isPrimary || event.button !== 0) return;
    suppressClick.current = false;
    const anchor = hitBar(event.currentTarget, event.clientX, event.clientY);
    if (anchor === null) return;
    pin(pinned ?? current);
    gesture.current = { id: event.pointerId, anchor, x: event.clientX, y: event.clientY, dragged: false, prior: range };
    // Keep the original note as click target for a tap. Hit-test the actual pointer on moves.
    (event.target as Element).setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!g || g.id !== event.pointerId || !enabled) return;
    if (!g.dragged && Math.hypot(event.clientX - g.x, event.clientY - g.y) < 6) return;
    const end = hitBar(event.currentTarget, event.clientX, event.clientY);
    if (end === null) return;
    g.dragged = true;
    setRange(previous => previous?.anchor === g.anchor && previous.end === end ? previous : { anchor: g.anchor, end });
  }

  function finish(event: PointerEvent<HTMLDivElement>, cancelled: boolean) {
    const g = gesture.current;
    if (!g || g.id !== event.pointerId) return;
    if (!cancelled) onPointerMove(event);
    gesture.current = null;
    suppressClick.current = g.dragged;
    if (cancelled) setRange(g.prior);
    if (g.dragged && !cancelled) nextEnd.current = false;
    else if (!tapMode && !g.prior) pin(null);
  }

  function onClickCapture(event: MouseEvent<HTMLDivElement>) {
    if (!enabled) return;
    if (event.detail && suppressClick.current) {
      event.stopPropagation();
      suppressClick.current = false;
    } else if (!tapMode && range) clear();
  }

  return {
    pinned, range, tapMode, clear, pick,
    begin: () => { pin(current); setTapMode(true); nextEnd.current = false; },
    handlers: {
      onPointerDown, onPointerMove, onClickCapture,
      onPointerUp: (event: PointerEvent<HTMLDivElement>) => finish(event, false),
      onPointerCancel: (event: PointerEvent<HTMLDivElement>) => finish(event, true),
      onLostPointerCapture: (event: PointerEvent<HTMLDivElement>) => finish(event, true),
    },
  };
}

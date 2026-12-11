// The notifications panel (the header's bell): the recent attentions, newest first, and which of
// them this browser has not seen. The hub keeps the last 200 in memory (docs/API-agents.md §12);
// a hub restart starts over.

import { useEffect, useSyncExternalStore } from 'react';
import { api } from '../api';
import { prefs } from '../lib/format';
import type { Attention } from '../lib/types';
import { store } from '../store';

export const NOTIFY_KEEP = 50;

interface NotifyState {
  items: Attention[];
  bootId: string;
  /** The newest seq this browser has seen in the panel. */
  seen: number;
}

let state: NotifyState = { items: [], bootId: '', seen: 0 };
let watching = false;
const listeners = new Set<() => void>();

function set(next: Partial<NotifyState>) {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
}

function seenFor(bootId: string): number {
  const [b, n] = (prefs.get('notify.seen') ?? '').split(':');
  return b === bootId ? Number(n) || 0 : 0;
}

function load() {
  return api
    .attention(undefined, NOTIFY_KEEP)
    .then((r) => set({ items: [...(r.items ?? [])].reverse(), bootId: r.bootId, seen: seenFor(r.bootId) }))
    .catch(() => undefined);
}

function watch() {
  if (watching) return;
  watching = true;
  void load();
  store.onEvent((ev) => {
    if (ev.type === 'snapshot') void load();
    else if (ev.type === 'attention' && !state.items.some((a) => a.id === ev.attention.id)) {
      set({ items: [ev.attention, ...state.items].slice(0, NOTIFY_KEEP) });
    }
  });
}

export function useNotifications(): NotifyState {
  useEffect(watch, []);
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => state,
  );
}

/** How many this browser has not seen. */
export const unseen = (s: NotifyState) => s.items.filter((a) => a.seq > s.seen).length;

/** The panel was looked at: everything in it is seen. */
export function markSeen() {
  const top = state.items[0]?.seq ?? 0;
  if (top <= state.seen) return;
  prefs.set('notify.seen', `${state.bootId}:${top}`);
  set({ seen: top });
}

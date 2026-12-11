// The credential and sudo requests of agents (docs/API-vault.md), kept once for the whole page:
// the pill and its dialog, a chat's cards and the notifications panel read the same list.

import { useEffect, useSyncExternalStore } from 'react';
import { store } from '../store';
import { agentApi, type CredRequest } from './agents';

let items: CredRequest[] = [];
let watching = false;
const listeners = new Set<() => void>();

function load() {
  return agentApi
    .requests()
    .then((res) => {
      items = res.items ?? [];
      listeners.forEach((l) => l());
    })
    .catch(() => undefined);
}

function watch() {
  if (watching) return;
  watching = true;
  void load();
  store.onEvent((ev) => {
    if (ev.type === 'credentialRequest' || ev.type === 'snapshot') void load();
  });
}

/** Every request the hub keeps (waiting ones and those that ended lately), oldest first. */
export function useCredRequests(): CredRequest[] {
  useEffect(watch, []);
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => items,
  );
}

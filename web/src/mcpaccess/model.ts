// MCP access (docs/API-mcp-access.md): who may control NextBoard over /mcp, as keys and OAuth
// sign-ins, and the hub's last calls. One copy for the page, kept fresh by the mcpAccess event.

import { useEffect, useSyncExternalStore } from 'react';
import { apiRequest } from '../api';
import { store } from '../store';

export type AccessGroup = 'agents' | 'lead' | 'git' | 'commands';
export type ConfirmLevel = 'risky' | 'changes' | 'all';

export interface Access {
  name: string;
  groups: AccessGroup[];
  projects: string[];
  confirm: ConfirmLevel;
}

export interface Connection extends Access {
  id: string;
  kind: 'key' | 'oauth';
  hint?: string;
  client?: { id: string; name: string; host?: string };
  redirectHost?: string;
  createdAt: string;
  lastUsedAt: string | null;
  lastIp?: string;
  revokedAt: string | null;
}

export interface AccessCall {
  at: string;
  connectionId: string;
  connection: string;
  tool: string;
  summary: string;
  outcome: 'read' | 'done' | 'asked' | 'refused' | 'failed' | 'cancelled';
}

export interface AccessState {
  enabled: boolean;
  connections: Connection[];
  calls: AccessCall[];
}

/** A held OAuth sign-in, for the consent page. */
export interface AuthRequest {
  id: string;
  expiresAt: string;
  client: { id: string; name: string; uri?: string; logoUri?: string; how: 'metadata' | 'registered'; host?: string };
  redirectUri: string;
  redirectHost: string;
  loopback: boolean;
  groups: AccessGroup[];
}

export const GROUPS: { id: AccessGroup; label: string; hint: string; always?: boolean }[] = [
  { id: 'agents', label: 'Agents', hint: 'Send, answer, start, stop and close agents and NextCode chats.' },
  { id: 'lead', label: 'Board & lead', hint: 'Orders to the lead; pause, resume or stop missions.' },
  { id: 'git', label: 'Git', hint: 'Commit, pull, push, switch branch.' },
  { id: 'commands', label: 'Commands', hint: "Runs shell commands in a project's folder on its machine, as the machine's user (never as root).", always: true },
];

export const READ_HINT = 'Projects, agents and their answers, memory, git status and history, missions.';

export const CONFIRM_LEVELS: { value: ConfirmLevel; label: string }[] = [
  { value: 'risky', label: 'Risky only' },
  { value: 'changes', label: 'Anything that changes' },
  { value: 'all', label: 'Every call' },
];

export const CONFIRM_HINT = 'Risky = stop, close, push, switch branch, commands. Anything that changes = also sending to agents, the lead, starting agents, commits and pulls.';

export const accessApi = {
  state: () => apiRequest<AccessState>('GET', '/api/mcp-access'),
  setEnabled: (enabled: boolean) => apiRequest<AccessState>('PATCH', '/api/mcp-access', { enabled }),
  createKey: (a: Access) => apiRequest<{ connection: Connection; key: string }>('POST', '/api/mcp-access/keys', a),
  update: (id: string, a: Partial<Access>) => apiRequest<Connection>('PATCH', `/api/mcp-access/connections/${encodeURIComponent(id)}`, a),
  revoke: (id: string) => apiRequest<{ ok: boolean }>('DELETE', `/api/mcp-access/connections/${encodeURIComponent(id)}`),
  request: (id: string) => apiRequest<AuthRequest>('GET', `/api/mcp-access/authorize/${encodeURIComponent(id)}`),
  decide: (id: string, approve: boolean, a: Access) =>
    apiRequest<{ redirect: string }>('POST', `/api/mcp-access/authorize/${encodeURIComponent(id)}`, { approve, ...a }),
};

let state: AccessState | null = null;
let failed = '';
let watching = false;
const listeners = new Set<() => void>();
let timer = 0;

function load() {
  return accessApi
    .state()
    .then((s) => {
      state = s;
      failed = '';
    })
    .catch((err: unknown) => {
      failed = err instanceof Error ? err.message : String(err);
    })
    .finally(() => listeners.forEach((l) => l()));
}

function watch() {
  if (watching) return;
  watching = true;
  void load();
  store.onEvent((ev) => {
    if (ev.type !== 'mcpAccess' && ev.type !== 'snapshot') return;
    // calls come in bursts: one reload for a burst
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void load(), 250);
  });
}

/** Reload now (after a change made here). */
export function reloadAccess() {
  return load();
}

/** The hub's MCP access, or null while it loads; the error when it cannot be read. */
export function useAccess(): { state: AccessState | null; error: string } {
  useEffect(watch, []);
  const s = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => state,
  );
  return { state: s, error: failed };
}

/** The MCP endpoint as this browser reaches the hub. */
export function mcpUrl(origin = window.location.origin): string {
  return `${origin}/mcp`;
}

/** Plain HTTP on an address other than loopback: the OAuth spec wants HTTPS there. */
export function insecureAddress(loc: { protocol: string; hostname: string } = window.location): boolean {
  if (loc.protocol === 'https:') return false;
  const h = loc.hostname;
  return !(h === 'localhost' || h === '::1' || h === '[::1]' || /^127\./.test(h));
}

/** Configuration examples for a key, by client. */
export function keyExamples(url: string, key: string): { id: string; label: string; text: string }[] {
  return [
    {
      id: 'claude',
      label: 'Claude Code',
      text: `claude mcp add --transport http nextboard ${url} \\\n  --header "Authorization: Bearer ${key}"`,
    },
    {
      id: 'json',
      label: 'mcp.json',
      text: JSON.stringify({ mcpServers: { nextboard: { type: 'http', url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
    },
    {
      id: 'codex',
      label: 'Codex',
      text: `# ~/.codex/config.toml\n[mcp_servers.nextboard]\nurl = "${url}"\nbearer_token_env_var = "NEXTBOARD_MCP_KEY"\n\n# then: export NEXTBOARD_MCP_KEY=${key}`,
    },
    {
      id: 'realtime',
      label: 'OpenAI Realtime',
      text: `// session.update → session.tools\n${JSON.stringify({ type: 'mcp', server_label: 'nextboard', server_url: url, authorization: key, require_approval: 'never' }, null, 2)}`,
    },
    {
      id: 'curl',
      label: 'curl',
      text: `curl -s ${url} -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
    },
  ];
}

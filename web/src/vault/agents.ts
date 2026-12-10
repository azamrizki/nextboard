// Agents asking to use a credential (docs/API-vault.md, "Agents using a credential").
//
// The item's own blob says which projects' agents may ask for it, and only that counts. The hub
// keeps a plain-text catalog of names so that agents can see what to ask for; the dialog that
// hands a value out reads the blob again, so an entry nobody wrote here opens nothing.

import { apiRequest, errorMessage } from '../api';
import type { SudoApproval, VaultItem } from './model';

export interface AgentValue {
  name: string;
  value: string;
}

const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_VALUES = 32;

/**
 * What a command can be given from this item, under the names agents see. Cards and identities
 * give nothing of their own: a payment card or a passport number has no business in a command.
 */
export function agentValues(it: VaultItem): AgentValue[] {
  const out: AgentValue[] = [];
  const seen = new Set<string>();
  const add = (name: string, value: string | undefined) => {
    const n = name.trim();
    if (!n || !value || n.length > 100 || CONTROL.test(n) || seen.has(n.toLowerCase())) return;
    seen.add(n.toLowerCase());
    out.push({ name: n, value });
  };
  const v = it.values;
  if (it.type === 'login') {
    add('username', v.username);
    add('password', v.password);
  } else if (it.type === 'note') add('note', it.notes);
  else if (it.type === 'ssh') {
    add('privateKey', v.privateKey);
    add('publicKey', v.publicKey);
  }
  for (const f of it.fields) add(f.name, f.value);
  return out.slice(0, MAX_VALUES);
}

/** The public part of an item's sudo setting: what the hub needs, never the password. */
export interface AgentSudo {
  machines: { id: string; user?: string }[];
  approval: SudoApproval;
  patterns?: string[];
}

export interface AgentEntry {
  id: string;
  name: string;
  type: string;
  projects: string[];
  values: string[];
  sudo?: AgentSudo;
  updatedAt?: string;
}

const SUDO_USER = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;

/** The sudo part of an item's entry: a login with a password, on machines the hub knows. */
export function agentSudoFor(it: VaultItem, knownMachines?: Set<string>): AgentSudo | undefined {
  const s = it.agents?.sudo;
  if (!s || it.type !== 'login' || !it.values.password) return undefined;
  const machines = s.machines
    .filter((m) => m.id && (!knownMachines || knownMachines.has(m.id)))
    .slice(0, 32)
    .map((m) => (m.user && SUDO_USER.test(m.user) ? { id: m.id, user: m.user } : { id: m.id }));
  if (!machines.length) return undefined;
  const patterns = (s.patterns ?? []).map((p) => p.replace(new RegExp(CONTROL.source, 'g'), ' ').trim().slice(0, 200).trim()).filter(Boolean).slice(0, 32);
  return { machines, approval: s.approval, ...(patterns.length ? { patterns } : {}) };
}

/** The catalog entry this item should have: none when it is not shared, in the trash, or gives nothing. */
export function agentEntryFor(it: VaultItem, known?: Set<string>, knownMachines?: Set<string>): AgentEntry | null {
  if (it.deletedAt || !it.agents) return null;
  const projects = [...new Set(it.agents.projects)].filter((p) => !known || known.has(p)).sort();
  const values = agentValues(it).map((x) => x.name);
  const name = it.name.replace(new RegExp(CONTROL.source, 'g'), ' ').trim().slice(0, 200).trim();
  if (!projects.length || !values.length || !name) return null;
  const sudo = agentSudoFor(it, knownMachines);
  return { id: it.id, name, type: it.type, projects, values, ...(sudo ? { sudo } : {}) };
}

const sudoKey = (s: AgentSudo | undefined) => (s ? JSON.stringify([s.machines.map((m) => [m.id, m.user ?? '']), s.approval, s.patterns ?? []]) : '');

export const sameEntry = (a: AgentEntry | undefined, b: AgentEntry | null) =>
  !!a &&
  !!b &&
  a.name === b.name &&
  a.type === b.type &&
  a.projects.join('\n') === b.projects.join('\n') &&
  a.values.join('\n') === b.values.join('\n') &&
  sudoKey(a.sudo) === sudoKey(b.sudo);

/** The item's sudo setting for a machine, from its blob: what the approval dialog trusts. */
export function sudoOn(it: VaultItem, machineId: string) {
  const s = it.agents?.sudo;
  return s && it.type === 'login' && s.machines.some((m) => m.id === machineId) ? s : undefined;
}

/** Which grants the item's blob lets the owner give with an approval. */
export function grantScopes(approval: SudoApproval | undefined): GrantScope[] {
  if (approval === 'always') return ['once', 'session', 'always'];
  if (approval === 'session') return ['once', 'session'];
  return ['once'];
}

/** Whether a command fits a pattern as the hub matches it (sudorun.go, sudoPatternMatch). */
export function sudoPatternMatch(pattern: string, command: string): boolean {
  const cmd = command.trim().split(/\s+/).join(' ');
  if (/[;&|`$<>(){}\\\n\r'"]/.test(cmd)) return false;
  const pieces = pattern.trim().split(/\s+/).join(' ').split('*');
  if (pieces.length === 1) return cmd === pieces[0];
  if (!cmd.startsWith(pieces[0])) return false;
  let rest = cmd.slice(pieces[0].length);
  for (const p of pieces.slice(1, -1)) {
    const i = rest.indexOf(p);
    if (i < 0) return false;
    rest = rest.slice(i + p.length);
  }
  return rest.endsWith(pieces[pieces.length - 1]);
}

// ---- requests ----

export interface CredUse {
  item: string;
  name: string;
  value: string;
  /** None: the value goes to the command's standard input. */
  env?: string;
}

export type CredState = 'waiting' | 'running' | 'done' | 'denied' | 'expired' | 'failed';

export type GrantScope = 'once' | 'session' | 'always';

export interface CredRequest {
  id: string;
  /** credential (credential_run) or sudo (sudo_run); missing in older log lines: credential. */
  kind?: 'credential' | 'sudo' | '';
  state: CredState;
  sessionId: string;
  handle: string;
  agentId?: string;
  agent: string;
  console?: string;
  projectId: string;
  workspaceId: string;
  machineId: string;
  machine: string;
  /** user@host of a server. */
  target?: string;
  cwd: string;
  command: string;
  why: string;
  uses: CredUse[];
  /** sudo: who the command runs as. */
  user?: string;
  timeoutMs: number;
  createdAt: string;
  expiresAt: string;
  finishedAt?: string;
  exitCode?: number;
  durationMs?: number;
  note?: string;
  by?: string;
  /** once, session, always (the owner), or grant (a grant let it run without asking). */
  approved?: GrantScope | 'grant';
  grant?: string;
  /** A grant would have let it run, but the command matched none of its patterns. */
  outside?: boolean;
  /** How many times a value showed up in the output, hidden before the agent read it. */
  masked?: number;
}

/** What lets sudo_run go ahead without asking, in the hub's memory only. Never the password. */
export interface SudoGrant {
  id: string;
  scope: 'session' | 'always';
  item: string;
  itemName: string;
  agentId: string;
  agent: string;
  projectId: string;
  machineId: string;
  machine: string;
  user: string;
  sessionId?: string;
  handle?: string;
  console?: string;
  patterns?: string[];
  uses: number;
  by: string;
  request: string;
  createdAt: string;
  expiresAt?: string;
  lastUsedAt?: string;
}

const enc = encodeURIComponent;

export const agentApi = {
  list: () => apiRequest<{ items: AgentEntry[] | null }>('GET', '/api/vault/agents'),
  put: (e: AgentEntry | { id: string; projects: [] }) => apiRequest<{ entry: AgentEntry | null }>('PUT', `/api/vault/agents/${enc(e.id)}`, e),
  requests: () => apiRequest<{ items: CredRequest[] | null }>('GET', '/api/vault/requests'),
  approve: (id: string, values: string[], scope: GrantScope = 'once') =>
    apiRequest<CredRequest>('POST', `/api/vault/requests/${enc(id)}/approve`, scope === 'once' ? { values } : { values, grant: { scope } }),
  deny: (id: string, note: string) => apiRequest<CredRequest>('POST', `/api/vault/requests/${enc(id)}/deny`, { note }),
  log: (limit = 100) => apiRequest<{ items: CredRequest[] | null }>('GET', `/api/vault/agent-log?limit=${limit}`),
  grants: () => apiRequest<{ items: SudoGrant[] | null }>('GET', '/api/vault/grants'),
  revoke: (id: string) => apiRequest<unknown>('DELETE', `/api/vault/grants/${enc(id)}`),
  /** Lock all: the grants for a console's session end. */
  endSessionGrants: () => apiRequest<unknown>('DELETE', '/api/vault/grants?scope=session'),
};

/** Put this item's entry on the hub in line with its blob. */
export async function syncAgentEntry(it: VaultItem, known?: Set<string>, knownMachines?: Set<string>) {
  const want = agentEntryFor(it, known, knownMachines);
  try {
    await agentApi.put(want ?? { id: it.id, projects: [] });
  } catch (err) {
    console.warn('vault: could not update what agents may ask for', errorMessage(err));
  }
}

/**
 * Bring the whole catalog in line with the open vault: entries the blobs do not back go, the rest
 * is rewritten where it differs. Items that would not open are left as they are.
 */
export async function reconcileAgents(items: VaultItem[], known?: Set<string>, knownMachines?: Set<string>) {
  try {
    const hub = new Map((await agentApi.list()).items?.map((e) => [e.id, e]) ?? []);
    for (const it of items) {
      const want = agentEntryFor(it, known, knownMachines);
      const have = hub.get(it.id);
      if (want ? !sameEntry(have, want) : have) await agentApi.put(want ?? { id: it.id, projects: [] });
    }
  } catch (err) {
    console.warn('vault: could not check what agents may ask for', errorMessage(err));
  }
}

// ---- opening the approval dialog from elsewhere (a toast, a notification) ----

const openers = new Set<(id?: string) => void>();

export function onOpenCredentialRequest(fn: (id?: string) => void) {
  openers.add(fn);
  return () => {
    openers.delete(fn);
  };
}

export const openCredentialRequest = (id?: string) => openers.forEach((fn) => fn(id));

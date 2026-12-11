// Agents asking to use a credential (docs/API-vault.md, "Agents using a credential").
//
// The item's own blob says which projects' agents may ask for it, and only that counts. The hub
// keeps a plain-text catalog of names so that agents can see what to ask for; the dialog that
// hands a value out reads the blob again, so an entry nobody wrote here opens nothing.

import { apiRequest, errorMessage } from '../api';
import type { Machine, Project } from '../lib/types';
import type { SudoApproval, VaultItem } from './model';

/** The machines and projects the hub has: what a sudo password item is matched against. */
export interface HubView {
  machines: Machine[];
  projects: Project[];
}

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
  } else if (it.type === 'sudo') {
    // only for sudo_run: never its server or user as a value, nor a custom field; with No password
    // it is for sudo that asks for none (NOPASSWD), and gives an empty one
    if (it.noPassword) return [{ name: 'password', value: '' }];
    add('password', v.password);
    return out;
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
  /** A sudo password item left empty: sudo asks for no password there (NOPASSWD). */
  noPassword?: boolean;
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
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

/** A host as typed or as a machine has it: lower case, without a scheme, user@, :port or brackets. */
export function hostKey(h: string): string {
  let s = h.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^[^@/]*@/, '').replace(/\/.*$/, '');
  if (s.startsWith('[')) return s.slice(1, s.includes(']') ? s.indexOf(']') : undefined);
  if ((s.match(/:/g) ?? []).length === 1) s = s.slice(0, s.indexOf(':'));
  return s;
}

/** Every name a machine is known by: its host, SSH alias and name, and the addresses the hub found (the IP its alias stands for or its connection reached; This PC's IPs). */
export function machineHosts(m: Machine): string[] {
  return [m.host, m.sshConfigHost, m.name, ...(m.addresses ?? [])].filter(Boolean).map(hostKey);
}

/** Who a machine logs in as: set on it, or what its SSH alias says. */
export const machineUser = (m: Machine) => m.user || m.loginUser || '';

/**
 * The machines a sudo password item is the password of: those reached at its server's address
 * (IP, SSH alias or name) as its user. This PC for localhost or one of its own IPs.
 */
export function sudoMachines(it: VaultItem, machines: Machine[]): Machine[] {
  const host = hostKey(it.values.host ?? '');
  const user = (it.values.username ?? '').trim();
  if (it.type !== 'sudo' || !host) return [];
  return machines.filter((m) => {
    if (m.kind === 'local') return LOOPBACK.has(host) || (m.addresses ?? []).some((a) => hostKey(a) === host);
    const login = machineUser(m);
    return machineHosts(m).includes(host) && (!user || !login || login === user);
  });
}

/** The projects with a folder on one of these machines. */
export function projectsOn(machineIds: Set<string>, projects: Project[]): string[] {
  return projects.filter((p) => machineIds.has(p.machineId) || (p.parts ?? []).some((x) => machineIds.has(x.machineId))).map((p) => p.id);
}

/** Whether agents of a project may ask for the item, as its blob says. */
export function sharedWith(it: VaultItem, projectId: string, hub?: HubView): boolean {
  if (it.agents?.projects.includes(projectId)) return true;
  if (it.type !== 'sudo' || !it.agents?.onServer || !hub) return false;
  return projectsOn(new Set(sudoMachines(it, hub.machines).map((m) => m.id)), hub.projects).includes(projectId);
}

/** The sudo part of an item's entry: a login with a password, on machines the hub knows; or a sudo password, on its server. */
export function agentSudoFor(it: VaultItem, knownMachines?: Set<string>, hub?: HubView): AgentSudo | undefined {
  const s = it.agents?.sudo;
  if (!s || (it.type !== 'login' && it.type !== 'sudo') || (!it.values.password && !(it.type === 'sudo' && it.noPassword))) return undefined;
  const user = (it.values.username ?? '').trim();
  const picked = it.type === 'sudo' ? (hub ? sudoMachines(it, hub.machines).map((m) => ({ id: m.id, user })) : []) : s.machines;
  const machines = picked
    .filter((m) => m.id && (!knownMachines || knownMachines.has(m.id)))
    .slice(0, 32)
    .map((m) => (m.user && SUDO_USER.test(m.user) ? { id: m.id, user: m.user } : { id: m.id }));
  if (!machines.length) return undefined;
  const patterns = (s.patterns ?? []).map((p) => p.replace(new RegExp(CONTROL.source, 'g'), ' ').trim().slice(0, 200).trim()).filter(Boolean).slice(0, 32);
  return { machines, approval: s.approval, ...(patterns.length ? { patterns } : {}), ...(it.type === 'sudo' && it.noPassword ? { noPassword: true } : {}) };
}

/**
 * The catalog entry this item should have: none when it is not shared, in the trash, or gives
 * nothing; undefined when that cannot be told yet (a sudo password before the hub's machines are known).
 */
export function agentEntryFor(it: VaultItem, known?: Set<string>, knownMachines?: Set<string>, hub?: HubView): AgentEntry | null | undefined {
  if (it.deletedAt || !it.agents) return null;
  if (it.type === 'sudo' && !hub) return undefined;
  const sudo = agentSudoFor(it, knownMachines, hub);
  const shared = new Set(it.agents.projects);
  if (it.type === 'sudo' && it.agents.onServer && sudo && hub) for (const p of projectsOn(new Set(sudo.machines.map((m) => m.id)), hub.projects)) shared.add(p);
  const projects = [...shared]
    .filter((p) => !known || known.has(p))
    .sort()
    .slice(0, 64);
  const values = agentValues(it).map((x) => x.name);
  const name = it.name.replace(new RegExp(CONTROL.source, 'g'), ' ').trim().slice(0, 200).trim();
  if (!projects.length || !values.length || !name || (it.type === 'sudo' && !sudo)) return null;
  return { id: it.id, name, type: it.type, projects, values, ...(sudo ? { sudo } : {}) };
}

const sudoKey = (s: AgentSudo | undefined) => (s ? JSON.stringify([s.machines.map((m) => [m.id, m.user ?? '']), s.approval, s.patterns ?? [], !!s.noPassword]) : '');

export const sameEntry = (a: AgentEntry | undefined, b: AgentEntry | null) =>
  !!a &&
  !!b &&
  a.name === b.name &&
  a.type === b.type &&
  a.projects.join('\n') === b.projects.join('\n') &&
  a.values.join('\n') === b.values.join('\n') &&
  sudoKey(a.sudo) === sudoKey(b.sudo);

/** The item's sudo setting for a machine, from its blob: what the approval dialog trusts. */
export function sudoOn(it: VaultItem, machineId: string, machines?: Machine[]) {
  const s = it.agents?.sudo;
  if (!s) return undefined;
  if (it.type === 'sudo') return machines && sudoMachines(it, machines).some((m) => m.id === machineId) ? s : undefined;
  return it.type === 'login' && s.machines.some((m) => m.id === machineId) ? s : undefined;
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
  /** sudo: the item has no password (NOPASSWD); the approval gives an empty one. */
  noPassword?: boolean;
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
export async function syncAgentEntry(it: VaultItem, known?: Set<string>, knownMachines?: Set<string>, hub?: HubView) {
  const want = agentEntryFor(it, known, knownMachines, hub);
  if (want === undefined) return;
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
export async function reconcileAgents(items: VaultItem[], known?: Set<string>, knownMachines?: Set<string>, view?: HubView) {
  try {
    const hub = new Map((await agentApi.list()).items?.map((e) => [e.id, e]) ?? []);
    for (const it of items) {
      const want = agentEntryFor(it, known, knownMachines, view);
      if (want === undefined) continue;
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

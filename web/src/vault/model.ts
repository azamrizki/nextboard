// What is inside a vault blob, and how it is shown. The types follow Bitwarden's, so that its
// exports come in whole and an export from here goes back.

import type { IconName } from '../components/Icon';

export const ITEM_TYPES = ['login', 'card', 'identity', 'note', 'ssh', 'sudo'] as const;
export type ItemType = (typeof ITEM_TYPES)[number];

export interface CustomField {
  name: string;
  value: string;
  hidden: boolean;
}

export interface PasswordUse {
  password: string;
  at: string;
}

/** Which projects' agents may ask to use an item (agents.ts). Inside the blob, so the hub cannot change it. */
export interface AgentShare {
  projects: string[];
  /** A login's password is the sudo password on these machines: agents use it through sudo_run. */
  sudo?: SudoShare;
  /** A sudo password item: agents of every project on its server may use it, not only `projects`. */
  onServer?: boolean;
}

export const SUDO_APPROVALS = ['ask', 'session', 'always'] as const;
export type SudoApproval = (typeof SUDO_APPROVALS)[number];

export interface SudoShare {
  /** The machine, and the account on it whose password this is ('' = its login user). */
  machines: { id: string; user: string }[];
  /** What the owner may allow when approving: each command, a console's session, or always (while the hub runs). */
  approval: SudoApproval;
  /** With a session or always grant, only commands matching one of these run without asking. */
  patterns?: string[];
}

/** A passkey of a site (passkeys.ts). `secret` signs in this browser and nowhere else. */
export interface StoredPasskey {
  rpId: string;
  credentialId: string;
  userHandle: string;
  userName: string;
  secret: string;
  createdAt: string;
}

export interface VaultItem {
  k: 'item';
  id: string;
  rev: number;
  type: ItemType;
  name: string;
  notes: string;
  favorite: boolean;
  folderId: string;
  /** The type's own fields, by the keys in TYPE_SCHEMA. */
  values: Record<string, string>;
  /** A login's addresses. */
  uris: string[];
  fields: CustomField[];
  /** Earlier passwords of a login, newest first. */
  history: PasswordUse[];
  createdAt: string;
  updatedAt: string;
  /** In the trash since. */
  deletedAt?: string;
  agents?: AgentShare;
  passkeys?: StoredPasskey[];
  /** A sudo password item for sudo that asks for none there (NOPASSWD): it holds no password. */
  noPassword?: boolean;
}

export interface VaultFolder {
  k: 'folder';
  id: string;
  rev: number;
  name: string;
}

export type VaultRecord = VaultItem | VaultFolder;

export type FieldKind = 'text' | 'secret' | 'password' | 'totp' | 'multiline';

export interface FieldDef {
  key: string;
  label: string;
  kind?: FieldKind;
  mono?: boolean;
  /** Takes the whole row of the form. */
  wide?: boolean;
}

export interface TypeSchema {
  label: string;
  /** For "2 logins", and for the kind of item a list holds. */
  plural: string;
  icon: IconName;
  fields: FieldDef[];
}

export const TYPE_SCHEMA: Record<ItemType, TypeSchema> = {
  login: {
    label: 'Login',
    plural: 'Logins',
    icon: 'globe',
    fields: [
      { key: 'username', label: 'Username', mono: true, wide: true },
      { key: 'password', label: 'Password', kind: 'password', mono: true },
      { key: 'totp', label: 'Authenticator key', kind: 'totp', mono: true },
    ],
  },
  card: {
    label: 'Card',
    plural: 'Cards',
    icon: 'creditCard',
    fields: [
      { key: 'cardholderName', label: 'Cardholder name' },
      { key: 'brand', label: 'Brand' },
      { key: 'number', label: 'Number', kind: 'secret', mono: true },
      { key: 'code', label: 'Security code', kind: 'secret', mono: true },
      { key: 'expMonth', label: 'Expiry month', mono: true },
      { key: 'expYear', label: 'Expiry year', mono: true },
    ],
  },
  identity: {
    label: 'Identity',
    plural: 'Identities',
    icon: 'user',
    fields: [
      { key: 'title', label: 'Title' },
      { key: 'firstName', label: 'First name' },
      { key: 'middleName', label: 'Middle name' },
      { key: 'lastName', label: 'Last name' },
      { key: 'username', label: 'Username', mono: true },
      { key: 'company', label: 'Company' },
      { key: 'email', label: 'Email', mono: true },
      { key: 'phone', label: 'Phone', mono: true },
      { key: 'ssn', label: 'National ID', kind: 'secret', mono: true },
      { key: 'passportNumber', label: 'Passport number', kind: 'secret', mono: true },
      { key: 'licenseNumber', label: 'License number', kind: 'secret', mono: true },
      { key: 'address1', label: 'Address' },
      { key: 'address2', label: 'Address 2' },
      { key: 'address3', label: 'Address 3' },
      { key: 'city', label: 'City' },
      { key: 'state', label: 'State or province' },
      { key: 'postalCode', label: 'Postal code', mono: true },
      { key: 'country', label: 'Country' },
    ],
  },
  note: { label: 'Secure note', plural: 'Secure notes', icon: 'note', fields: [] },
  ssh: {
    label: 'SSH key',
    plural: 'SSH keys',
    icon: 'terminal',
    fields: [
      { key: 'publicKey', label: 'Public key', kind: 'multiline', mono: true },
      { key: 'fingerprint', label: 'Fingerprint', mono: true, wide: true },
      { key: 'privateKey', label: 'Private key', kind: 'multiline', mono: true },
    ],
  },
  sudo: {
    label: 'Sudo password',
    plural: 'Sudo passwords',
    icon: 'shield',
    fields: [
      { key: 'host', label: 'Server (IP or host name)', mono: true, wide: true },
      { key: 'username', label: 'User', mono: true },
      { key: 'password', label: 'Password', kind: 'password', mono: true },
    ],
  },
};

/** A multiline field holding something secret: masked like any other. */
export const isSecretField = (type: ItemType, f: FieldDef) => f.kind === 'secret' || f.kind === 'password' || f.kind === 'totp' || (type === 'ssh' && f.key === 'privateKey');

/** How long an item stays in the trash, as in Bitwarden. */
export const TRASH_DAYS = 30;
/** Earlier passwords kept per login. */
export const HISTORY_MAX = 5;

export function emptyItem(type: ItemType, id: string, folderId = ''): VaultItem {
  const now = new Date().toISOString();
  const it: VaultItem = { k: 'item', id, rev: 0, type, name: '', notes: '', favorite: false, folderId, values: {}, uris: type === 'login' ? [''] : [], fields: [], history: [], createdAt: now, updatedAt: now };
  // a sudo password is there for agents: on for every project on its server, asking each time
  if (type === 'sudo') it.agents = { projects: [], onServer: true, sudo: { machines: [], approval: 'ask' } };
  return it;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** What a blob holds may come from an older version: never trust its shape. */
export function readRecord(raw: unknown, id: string, rev: number): VaultRecord | null {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!o) return null;
  if (o.k === 'folder') return { k: 'folder', id, rev, name: str(o.name) };
  if (o.k !== 'item') return null;
  const type = (ITEM_TYPES as readonly unknown[]).includes(o.type) ? (o.type as ItemType) : 'note';
  const values: Record<string, string> = {};
  if (o.values && typeof o.values === 'object') for (const [k, v] of Object.entries(o.values)) if (typeof v === 'string') values[k] = v;
  const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
  return {
    k: 'item',
    id,
    rev,
    type,
    name: str(o.name),
    notes: str(o.notes),
    favorite: o.favorite === true,
    folderId: str(o.folderId),
    values,
    uris: Array.isArray(o.uris) ? o.uris.filter((u): u is string => typeof u === 'string') : [],
    fields: list(o.fields).map((f) => ({ name: str(f.name), value: str(f.value), hidden: f.hidden === true })),
    history: list(o.history).map((h) => ({ password: str(h.password), at: str(h.at) })),
    createdAt: str(o.createdAt),
    updatedAt: str(o.updatedAt),
    deletedAt: typeof o.deletedAt === 'string' ? o.deletedAt : undefined,
    agents: readShare(o.agents),
    passkeys: readPasskeys(o.passkeys),
    // an empty one from before the checkbox was NOPASSWD too
    ...(type === 'sudo' && (o.noPassword === true || !values.password) ? { noPassword: true } : {}),
  };
}

function readPasskeys(v: unknown): StoredPasskey[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: StoredPasskey[] = [];
  for (const raw of v) {
    const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    if (str(p.rpId) && str(p.credentialId) && str(p.secret)) out.push({ rpId: str(p.rpId), credentialId: str(p.credentialId), userHandle: str(p.userHandle), userName: str(p.userName), secret: str(p.secret), createdAt: str(p.createdAt) });
  }
  return out.length ? out : undefined;
}

function readShare(v: unknown): AgentShare | undefined {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  if (!o || !Array.isArray(o.projects)) return undefined;
  const share: AgentShare = { projects: [...new Set(o.projects.filter((p): p is string => typeof p === 'string' && p !== ''))] };
  const sudo = readSudo(o.sudo);
  if (sudo) share.sudo = sudo;
  if (o.onServer === true) share.onServer = true;
  return share;
}

function readSudo(v: unknown): SudoShare | undefined {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  if (!o || !Array.isArray(o.machines)) return undefined;
  const machines: SudoShare['machines'] = [];
  for (const raw of o.machines) {
    const m = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    if (str(m.id) && !machines.some((x) => x.id === m.id)) machines.push({ id: str(m.id), user: str(m.user) });
  }
  const approval = (SUDO_APPROVALS as readonly unknown[]).includes(o.approval) ? (o.approval as SudoApproval) : 'ask';
  const patterns = Array.isArray(o.patterns) ? [...new Set(o.patterns.filter((p): p is string => typeof p === 'string' && p.trim() !== '').map((p) => p.trim()))] : [];
  return { machines, approval, ...(patterns.length ? { patterns } : {}) };
}

/** Second line of a list row: never anything secret. */
export function itemSubtitle(it: VaultItem): string {
  const v = it.values;
  switch (it.type) {
    case 'login':
      return v.username || hostOf(it.uris[0] ?? '');
    case 'card': {
      const digits = (v.number ?? '').replace(/\D/g, '');
      const last = digits.length >= 4 ? `•••• ${digits.slice(-4)}` : '';
      return [v.brand, last].filter(Boolean).join(' ');
    }
    case 'identity':
      return [v.firstName, v.lastName].filter(Boolean).join(' ') || v.email || '';
    case 'ssh':
      return v.fingerprint ?? '';
    case 'sudo':
      return [v.username, v.host].filter(Boolean).join('@');
    default:
      return '';
  }
}

export function hostOf(uri: string): string {
  const href = safeHref(uri);
  if (!href) return uri;
  try {
    return new URL(href).host;
  } catch {
    return uri;
  }
}

/**
 * A link for an address, or null. Only http and https ever become a link: an imported
 * `javascript:` address must stay text.
 */
export function safeHref(uri: string): string | null {
  const v = uri.trim();
  if (!v) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

// ---- which items a card shows ----

/** all | favorites | trash | type:<type> | folder:<id>, and folder: is "no folder". */
export type NavKey = string;

export function inNav(it: VaultItem, nav: NavKey): boolean {
  if (nav === 'trash') return !!it.deletedAt;
  if (it.deletedAt) return false;
  if (nav === 'all') return true;
  if (nav === 'favorites') return it.favorite;
  if (nav.startsWith('type:')) return it.type === nav.slice(5);
  if (nav.startsWith('folder:')) return it.folderId === nav.slice(7);
  return false;
}

/** Search looks at what you would recognise an item by, and never at a secret. */
export function matchesQuery(it: VaultItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = [it.name, it.notes, it.values.username, it.values.email, it.values.brand, it.values.company, it.values.cardholderName, ...it.uris, ...it.fields.map((f) => f.name)];
  return hay.some((s) => s?.toLowerCase().includes(q));
}

export const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

// ---- filling (FillDialog) ----

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0']);

/** Is this login saved for this site? A subdomain counts, the other way round does not. */
export function matchesSite(it: VaultItem, host: string, port: number): boolean {
  const page = host.toLowerCase();
  return it.uris.some((uri) => {
    const href = safeHref(uri);
    if (!href) return false;
    const u = new URL(href);
    const saved = u.hostname.toLowerCase();
    if (u.port && Number(u.port) !== port) return false;
    if (LOCAL.has(saved) && LOCAL.has(page)) return true;
    return page === saved || page.endsWith(`.${saved}`);
  });
}

/** A hint only, for sorting: a window's title proves nothing about the site in it. */
export function matchesTitle(it: VaultItem, title: string): boolean {
  const t = title.toLowerCase();
  const words = [it.name, ...it.uris.map((u) => hostOf(u).split('.').slice(-2, -1)[0] ?? '')];
  return words.some((w) => w.length >= 3 && t.includes(w.toLowerCase()));
}

export const isFillable = (it: VaultItem) => it.type === 'login' && !it.deletedAt;

/** What a card or an identity gives a page, by the page's autocomplete tokens. */
export function fillFieldsOf(it: VaultItem): Record<string, string> {
  const v = it.values;
  if (it.type === 'card') {
    const month = (v.expMonth ?? '').trim().padStart(2, '0').slice(-2);
    const year = (v.expYear ?? '').trim();
    const yy = year.slice(-2);
    return pick({
      'cc-name': v.cardholderName,
      'cc-number': (v.number ?? '').replace(/[\s-]/g, ''),
      'cc-csc': v.code,
      'cc-exp-month': (v.expMonth ?? '').trim() ? month : '',
      'cc-exp-year': year,
      'cc-exp': (v.expMonth ?? '').trim() && yy ? `${month}/${yy}` : '',
      'cc-type': v.brand,
    });
  }
  if (it.type === 'identity') {
    return pick({
      'given-name': v.firstName,
      'additional-name': v.middleName,
      'family-name': v.lastName,
      name: [v.firstName, v.middleName, v.lastName].map((x) => (x ?? '').trim()).filter(Boolean).join(' '),
      organization: v.company,
      email: v.email,
      tel: v.phone,
      'address-line1': v.address1,
      'address-line2': v.address2,
      'address-line3': v.address3,
      'address-level2': v.city,
      'address-level1': v.state,
      'postal-code': v.postalCode,
      'country-name': v.country,
      username: v.username,
    });
  }
  return {};
}

function pick(o: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) if (v && v.trim()) out[k] = v.trim();
  return out;
}

/** The values of a card or an identity a person may want to put into a field one at a time. */
export function fillPiecesOf(it: VaultItem): { label: string; value: string }[] {
  const f = fillFieldsOf(it);
  const labels: Record<string, string> =
    it.type === 'card'
      ? { 'cc-number': 'Number', 'cc-exp': 'Expiry', 'cc-csc': 'Code', 'cc-name': 'Name' }
      : { name: 'Name', email: 'Email', tel: 'Phone', 'address-line1': 'Address', 'address-level2': 'City', 'postal-code': 'Postal code', 'country-name': 'Country' };
  return Object.entries(labels)
    .filter(([k]) => f[k])
    .map(([k, label]) => ({ label, value: f[k] }));
}

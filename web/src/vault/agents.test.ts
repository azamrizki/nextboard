import { describe, expect, it } from 'vitest';
import type { Machine, Project } from '../lib/types';
import { agentEntryFor, agentValues, grantScopes, hostKey, sameEntry, sharedWith, sudoMachines, sudoOn, sudoPatternMatch } from './agents';
import { emptyItem, readRecord, type VaultItem } from './model';

function login(patch: Partial<VaultItem> = {}): VaultItem {
  return { ...emptyItem('login', 'item-0001'), name: 'Stripe test', values: { username: 'deploy', password: 'sk_test_123', totp: 'JBSWY3DP' }, ...patch };
}

describe('agentValues', () => {
  it('gives a login its username, password and custom fields, never the authenticator key', () => {
    const it = login({ fields: [{ name: 'STRIPE_KEY', value: 'sk_live', hidden: true }, { name: 'empty', value: '', hidden: false }, { name: ' Password ', value: 'dup', hidden: true }] });
    expect(agentValues(it).map((v) => v.name)).toEqual(['username', 'password', 'STRIPE_KEY']);
  });

  it('gives cards and identities nothing of their own', () => {
    const card = { ...emptyItem('card', 'item-0002'), values: { number: '4242424242424242', code: '123' } };
    expect(agentValues(card)).toEqual([]);
    const ssh = { ...emptyItem('ssh', 'item-0003'), values: { privateKey: 'KEY', publicKey: 'PUB' } };
    expect(agentValues(ssh).map((v) => v.name)).toEqual(['privateKey', 'publicKey']);
    const note = { ...emptyItem('note', 'item-0004'), notes: 'token' };
    expect(agentValues(note)).toEqual([{ name: 'note', value: 'token' }]);
  });

  it('leaves out names no catalog may hold', () => {
    const it = login({ values: {}, fields: [{ name: 'a\nb', value: 'x', hidden: true }, { name: 'x'.repeat(101), value: 'x', hidden: true }] });
    expect(agentValues(it)).toEqual([]);
  });
});

describe('agentEntryFor', () => {
  it('is what the hub gets: names, never a value', () => {
    const it = login({ agents: { projects: ['p_b', 'p_a', 'p_b'] } });
    const e = agentEntryFor(it);
    expect(e).toEqual({ id: 'item-0001', name: 'Stripe test', type: 'login', projects: ['p_a', 'p_b'], values: ['username', 'password'] });
    expect(JSON.stringify(e)).not.toContain('sk_test');
  });

  it('is nothing when not shared, in the trash, or with no project left', () => {
    expect(agentEntryFor(login())).toBeNull();
    expect(agentEntryFor(login({ agents: { projects: [] } }))).toBeNull();
    expect(agentEntryFor(login({ agents: { projects: ['p_a'] }, deletedAt: new Date().toISOString() }))).toBeNull();
    expect(agentEntryFor(login({ agents: { projects: ['p_gone'] } }), new Set(['p_a']))).toBeNull();
    expect(agentEntryFor(login({ agents: { projects: ['p_a'] }, values: {} }))).toBeNull();
  });

  it('compares entries by what agents would see', () => {
    const a = agentEntryFor(login({ agents: { projects: ['p_a'] } }))!;
    expect(sameEntry({ ...a, updatedAt: 'x' }, a)).toBe(true);
    expect(sameEntry({ ...a, projects: ['p_b'] }, a)).toBe(false);
    expect(sameEntry(undefined, a)).toBe(false);
  });
});

describe('the share in a blob', () => {
  it('comes back from a blob, and junk does not', () => {
    const raw = { k: 'item', type: 'login', name: 'x', agents: { projects: ['p_a', 3, '', 'p_a'] } };
    expect((readRecord(raw, 'item-0001', 1) as VaultItem).agents).toEqual({ projects: ['p_a'] });
    expect((readRecord({ ...raw, agents: 'all' }, 'item-0001', 1) as VaultItem).agents).toBeUndefined();
    expect((readRecord({ ...raw, agents: undefined }, 'item-0001', 1) as VaultItem).agents).toBeUndefined();
  });
});

describe('sudo', () => {
  const sudoLogin = (sudo: NonNullable<VaultItem['agents']>['sudo']) => login({ agents: { projects: ['p_a'], sudo } });

  it('gives the hub the machines, approval and patterns, never the password', () => {
    const it = sudoLogin({ machines: [{ id: 'm_prod', user: 'deploy' }, { id: 'local', user: '' }, { id: 'm_gone', user: '' }], approval: 'session', patterns: [' apt-get install * ', ''] });
    const e = agentEntryFor(it, undefined, new Set(['m_prod', 'local']));
    expect(e?.sudo).toEqual({ machines: [{ id: 'm_prod', user: 'deploy' }, { id: 'local' }], approval: 'session', patterns: ['apt-get install *'] });
    expect(JSON.stringify(e)).not.toContain('sk_test');
  });

  it('is only for a login with a password, on a machine still there', () => {
    expect(agentEntryFor(sudoLogin({ machines: [{ id: 'm_gone', user: '' }], approval: 'ask' }), undefined, new Set(['local']))?.sudo).toBeUndefined();
    expect(agentEntryFor(login({ agents: { projects: ['p_a'], sudo: { machines: [{ id: 'local', user: '' }], approval: 'ask' } }, values: { username: 'x' }, fields: [{ name: 'k', value: 'v', hidden: true }] }))?.sudo).toBeUndefined();
    expect(agentEntryFor(sudoLogin({ machines: [{ id: 'local', user: 'bad user' }], approval: 'ask' }))?.sudo).toEqual({ machines: [{ id: 'local' }], approval: 'ask' });
  });

  it('counts a change of sudo as a change of the entry', () => {
    const a = agentEntryFor(sudoLogin({ machines: [{ id: 'local', user: '' }], approval: 'ask' }))!;
    const b = agentEntryFor(sudoLogin({ machines: [{ id: 'local', user: '' }], approval: 'always' }))!;
    expect(sameEntry(a, b)).toBe(false);
    expect(sameEntry({ ...a, sudo: undefined }, a)).toBe(false);
    expect(sameEntry({ ...a }, a)).toBe(true);
  });

  it('comes back from a blob, and junk does not', () => {
    const raw = { k: 'item', type: 'login', name: 'x', agents: { projects: ['p_a'], sudo: { machines: [{ id: 'local', user: 'me' }, { id: 'local' }, 3, { user: 'x' }], approval: 'forever', patterns: ['nginx -t', 7, ''] } } };
    expect((readRecord(raw, 'item-0001', 1) as VaultItem).agents?.sudo).toEqual({ machines: [{ id: 'local', user: 'me' }], approval: 'ask', patterns: ['nginx -t'] });
    expect((readRecord({ ...raw, agents: { projects: ['p_a'], sudo: 'yes' } }, 'item-0001', 1) as VaultItem).agents).toEqual({ projects: ['p_a'] });
  });

  it('offers only the grants the item allows', () => {
    expect(grantScopes('ask')).toEqual(['once']);
    expect(grantScopes('session')).toEqual(['once', 'session']);
    expect(grantScopes('always')).toEqual(['once', 'session', 'always']);
    expect(grantScopes(undefined)).toEqual(['once']);
    const it = sudoLogin({ machines: [{ id: 'local', user: '' }], approval: 'always' });
    expect(sudoOn(it, 'local')?.approval).toBe('always');
    expect(sudoOn(it, 'm_other')).toBeUndefined();
  });

  it('matches patterns as the hub does', () => {
    expect(sudoPatternMatch('apt-get install *', 'apt-get  install -y nginx')).toBe(true);
    expect(sudoPatternMatch('apt-get install *', 'apt-get install x; rm -rf /')).toBe(false);
    expect(sudoPatternMatch('nginx -t', 'nginx -tx')).toBe(false);
    expect(sudoPatternMatch('systemctl * nginx', 'systemctl restart nginx')).toBe(true);
  });
});

describe('a sudo password item', () => {
  const machine = (id: string, kind: 'local' | 'ssh', host: string, user: string, more: Partial<Machine> = {}) => ({ id, name: id, kind, host, user, sshConfigHost: '', ...more }) as Machine;
  const machines = [machine('local', 'local', '', ''), machine('m_prod', 'ssh', '203.0.113.10', 'deploy'), machine('m_root', 'ssh', '203.0.113.10', 'root'), machine('m_alias', 'ssh', '', 'deploy', { sshConfigHost: 'web-2' })];
  const project = (id: string, machineId: string, parts: string[] = []) => ({ id, machineId, parts: parts.map((m, i) => ({ id: `pt${i}`, name: 'x', machineId: m, path: '/srv' })) }) as unknown as Project;
  const projects = [project('p_shop', 'm_prod'), project('p_here', 'local', ['m_prod']), project('p_other', 'local')];
  const hub = { machines, projects };
  const sudoItem = (host: string, user = 'deploy', patch: Partial<VaultItem> = {}): VaultItem => ({ ...emptyItem('sudo', 'item-sudo1'), name: 'prod sudo', values: { host, username: user, password: 's3cret-sudo' }, ...patch });

  it('reads a host as typed', () => {
    expect(hostKey(' Deploy@203.0.113.10:22 ')).toBe('203.0.113.10');
    expect(hostKey('ssh://web-2/')).toBe('web-2');
    expect(hostKey('[2001:db8::1]:22')).toBe('2001:db8::1');
    expect(hostKey('2001:db8::1')).toBe('2001:db8::1');
  });

  it('is for the machines at its address that log in as its user', () => {
    expect(sudoMachines(sudoItem('203.0.113.10'), machines).map((m) => m.id)).toEqual(['m_prod']);
    expect(sudoMachines(sudoItem('203.0.113.10', 'root'), machines).map((m) => m.id)).toEqual(['m_root']);
    expect(sudoMachines(sudoItem('web-2'), machines).map((m) => m.id)).toEqual(['m_alias']);
    expect(sudoMachines(sudoItem('localhost'), machines).map((m) => m.id)).toEqual(['local']);
    expect(sudoMachines(sudoItem('198.51.100.7'), machines)).toEqual([]);
  });

  it('is found by the IP the hub knows a machine by, and the user its SSH alias logs in as', () => {
    const alias = machine('m_alias2', 'ssh', '', '', { sshConfigHost: 'db-1', addresses: ['192.0.2.20'], loginUser: 'ops' });
    const here = machine('local', 'local', '', '', { addresses: ['192.168.1.5', 'mypc'] });
    const list = [here, alias];
    expect(sudoMachines(sudoItem('192.0.2.20', 'ops'), list).map((m) => m.id)).toEqual(['m_alias2']);
    expect(sudoMachines(sudoItem('192.0.2.20', 'root'), list)).toEqual([]);
    expect(sudoMachines(sudoItem('192.168.1.5'), list).map((m) => m.id)).toEqual(['local']);
    expect(sudoMachines(sudoItem('MyPC'), list).map((m) => m.id)).toEqual(['local']);
  });

  it('is shared by default with every project on its server, and gives only its password', () => {
    const it = sudoItem('203.0.113.10');
    expect(it.agents).toEqual({ projects: [], onServer: true, sudo: { machines: [], approval: 'ask' } });
    expect(agentValues(it).map((v) => v.name)).toEqual(['password']);
    const e = agentEntryFor(it, undefined, undefined, hub);
    expect(e).toEqual({ id: 'item-sudo1', name: 'prod sudo', type: 'sudo', projects: ['p_here', 'p_shop'], values: ['password'], sudo: { machines: [{ id: 'm_prod', user: 'deploy' }], approval: 'ask' } });
    expect(JSON.stringify(e)).not.toContain('s3cret');
    expect(sharedWith(it, 'p_shop', hub)).toBe(true);
    expect(sharedWith(it, 'p_other', hub)).toBe(false);
    expect(sudoOn(it, 'm_prod', machines)).toBeTruthy();
    expect(sudoOn(it, 'm_root', machines)).toBeUndefined();
  });

  it('waits for the hub’s machines, and is nothing without a machine at its address', () => {
    expect(agentEntryFor(sudoItem('203.0.113.10'))).toBeUndefined();
    expect(agentEntryFor(sudoItem('198.51.100.7'), undefined, undefined, hub)).toBeNull();
    const picked = sudoItem('203.0.113.10', 'deploy', { agents: { projects: ['p_other'], sudo: { machines: [], approval: 'session' } } });
    expect(agentEntryFor(picked, undefined, undefined, hub)?.projects).toEqual(['p_other']);
  });

  it('with No password, is for sudo that asks for none (NOPASSWD)', () => {
    const it = sudoItem('203.0.113.10', 'deploy', { noPassword: true, values: { host: '203.0.113.10', username: 'deploy', password: 'left-behind' } });
    expect(agentValues(it)).toEqual([{ name: 'password', value: '' }]);
    // without it, an empty password gives nothing
    expect(agentEntryFor(sudoItem('203.0.113.10', 'deploy', { values: { host: '203.0.113.10', username: 'deploy' } }), undefined, undefined, hub)).toBeNull();
    // one kept before the checkbox, with an empty password, reads as No password
    expect((readRecord({ k: 'item', type: 'sudo', name: 'x', values: { host: 'h' } }, 'item-0001', 1) as VaultItem).noPassword).toBe(true);
    expect((readRecord({ k: 'item', type: 'sudo', name: 'x', values: { host: 'h', password: 'pw-1234' } }, 'item-0001', 1) as VaultItem).noPassword).toBeUndefined();
    const e = agentEntryFor(it, undefined, undefined, hub);
    expect(e?.values).toEqual(['password']);
    expect(e?.sudo).toEqual({ machines: [{ id: 'm_prod', user: 'deploy' }], approval: 'ask', noPassword: true });
    expect(sameEntry(e!, agentEntryFor(sudoItem('203.0.113.10'), undefined, undefined, hub)!)).toBe(false);
    expect(agentEntryFor(sudoItem('203.0.113.10'), undefined, undefined, hub)?.sudo?.noPassword).toBeUndefined();
    // a login without a password is no sudo password
    expect(agentEntryFor(login({ agents: { projects: ['p_a'], sudo: { machines: [{ id: 'local', user: '' }], approval: 'ask' } }, values: { username: 'x', password: '' } }))?.sudo).toBeUndefined();
  });
});

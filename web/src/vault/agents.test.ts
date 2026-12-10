import { describe, expect, it } from 'vitest';
import { agentEntryFor, agentValues, grantScopes, sameEntry, sudoOn, sudoPatternMatch } from './agents';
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

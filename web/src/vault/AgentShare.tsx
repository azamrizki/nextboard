// Which projects' agents may ask to use an item (agents.ts), and on which machines a login's
// password is the sudo password agents use through sudo_run. Part of the item form, and saved in
// the item's blob like everything else in it.

import { useMemo, useState } from 'react';
import { Button } from '../components/Button';
import { Checkbox, SegmentedControl } from '../components/form';
import { Icon } from '../components/Icon';
import { useMachines, useProjects } from '../store';
import { agentValues } from './agents';
import type { AgentShare, SudoApproval, SudoShare, VaultItem } from './model';

const APPROVALS: { value: SudoApproval; label: string; title: string }[] = [
  { value: 'ask', label: 'Ask every time', title: 'You approve each command.' },
  { value: 'session', label: 'Per console session', title: 'When you approve, you may let a console run more without asking until it closes, 8 h at most.' },
  { value: 'always', label: 'Always (while the hub runs)', title: 'When you approve, you may let an agent of a project run more on that machine without asking until the hub restarts.' },
];

function SudoField({ sudo, onChange }: { sudo: SudoShare | undefined; onChange: (sudo: SudoShare | undefined) => void }) {
  const machines = useMachines();
  const [pattern, setPattern] = useState('');
  const picked = new Map((sudo?.machines ?? []).map((m) => [m.id, m.user]));
  const approval = sudo?.approval ?? 'ask';
  const patterns = sudo?.patterns ?? [];

  const put = (next: Partial<SudoShare>) => {
    const s: SudoShare = { machines: sudo?.machines ?? [], approval, ...(patterns.length ? { patterns } : {}), ...next };
    if (s.patterns && !s.patterns.length) delete s.patterns;
    onChange(s.machines.length ? s : undefined);
  };
  const toggle = (id: string, yes: boolean) =>
    put({ machines: yes ? [...(sudo?.machines ?? []), { id, user: '' }] : (sudo?.machines ?? []).filter((m) => m.id !== id) });
  const setUser = (id: string, user: string) => put({ machines: (sudo?.machines ?? []).map((m) => (m.id === id ? { ...m, user } : m)) });
  const addPattern = () => {
    const p = pattern.trim();
    if (p && !patterns.includes(p)) put({ patterns: [...patterns, p] });
    setPattern('');
  };

  return (
    <div className="vault-sudo" role="group" aria-label="Use as sudo password on">
      <span className="field-label vault-sudo-title">
        <Icon name="shield" />
        Use as sudo password on
      </span>
      <ul className="plain vault-sudo-machines">
        {machines.map((m) => {
          const on = picked.has(m.id);
          const login = m.user && m.host ? `${m.user}@${m.host}` : m.kind === 'local' ? 'this computer' : m.host;
          return (
            <li key={m.id} className={on ? 'is-on' : ''}>
              <Checkbox
                checked={on}
                onChange={(yes) => toggle(m.id, yes)}
                label={
                  <span className="vault-sudo-who">
                    {m.name}
                    {login && <small>{login}</small>}
                  </span>
                }
              />
              {on && (
                <input
                  className="control mono vault-sudo-user"
                  aria-label={`Whose password it is on ${m.name}`}
                  placeholder={m.user ? `sudo user: ${m.user}` : 'sudo user: its login user'}
                  value={picked.get(m.id) ?? ''}
                  maxLength={32}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => setUser(m.id, e.target.value.trim())}
                />
              )}
            </li>
          );
        })}
      </ul>
      {sudo && (
        <>
          <div className="vault-sudo-row">
            <span className="field-label">Approval</span>
            <SegmentedControl size="sm" label="Approval" value={approval} options={APPROVALS} onChange={(a) => put({ approval: a })} />
          </div>
          {approval !== 'ask' && (
            <div className="vault-sudo-row">
              <span className="field-label">Skip asking only for</span>
              <div className="vault-sudo-patterns">
                {patterns.map((p) => (
                  <span key={p} className="vault-sudo-pattern">
                    <code>{p}</code>
                    <button type="button" aria-label={`Remove ${p}`} onClick={() => put({ patterns: patterns.filter((x) => x !== p) })}>
                      <Icon name="close" />
                    </button>
                  </span>
                ))}
                <input
                  className="control mono vault-sudo-user"
                  aria-label="Add a command pattern"
                  placeholder="e.g. apt-get install *"
                  value={pattern}
                  maxLength={200}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => setPattern(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addPattern();
                    }
                  }}
                />
                <Button size="sm" variant="ghost" icon="plus" onClick={addPattern} disabled={!pattern.trim()}>
                  Pattern
                </Button>
              </div>
            </div>
          )}
          <p className="vault-note">
            Agents never see the password. The hub hands it to sudo on that machine and nothing else; the command runs as root with no input, and its output comes back with every form of the password hidden. Each use is in Agent activity.
            {approval !== 'ask' && (patterns.length ? ' With a grant, a command that matches none of these patterns still asks.' : ' Without a pattern, a grant lets any command run without asking.')}
          </p>
        </>
      )}
    </div>
  );
}

export function AgentShareField({ item, onChange, error }: { item: VaultItem; onChange: (share: AgentShare | undefined) => void; error?: string }) {
  const projects = useProjects();
  const values = useMemo(() => agentValues(item).map((v) => v.name), [item]);
  const on = !!item.agents;
  // Cards and identities give nothing of their own: offer it once there is a field to give.
  if (!values.length && !on) return null;
  const picked = new Set(item.agents?.projects ?? []);
  const sudo = item.agents?.sudo;
  const toggle = (id: string, yes: boolean) => onChange({ ...item.agents, projects: yes ? [...picked, id] : [...picked].filter((p) => p !== id) });
  const setSudo = (next: SudoShare | undefined) => {
    const share: AgentShare = { projects: [...picked] };
    if (next) share.sudo = next;
    onChange(share);
  };

  return (
    <div className="vault-span vault-agents">
      <Checkbox checked={on} onChange={(yes) => onChange(yes ? { projects: [] } : undefined)} label="Agents may ask to use it" />
      {on && (
        <>
          <p className="vault-note">
            Agents of the projects you pick see its name and the names of its values{values.length ? `: ${values.join(', ')}` : ''}. They never see a value: every command that would get one waits for you to approve it.
          </p>
          <div className="vault-agents-projects" role="group" aria-label="Projects whose agents may ask">
            {projects.map((p) => (
              <Checkbox key={p.id} checked={picked.has(p.id)} onChange={(yes) => toggle(p.id, yes)} label={p.name} />
            ))}
          </div>
          {!values.length && <p className="vault-note">Nothing in it can go to a command yet: give it a password or a custom field.</p>}
          {item.type === 'login' && (item.values.password || sudo) && <SudoField sudo={sudo} onChange={setSudo} />}
          {error && (
            <span className="field-error" role="alert">
              {error}
            </span>
          )}
        </>
      )}
    </div>
  );
}

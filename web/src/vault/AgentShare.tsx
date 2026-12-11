// Which projects' agents may ask to use an item (agents.ts), and on which machines a login's
// password is the sudo password agents use through sudo_run. Part of the item form, and saved in
// the item's blob like everything else in it.

import { useMemo, useState } from 'react';
import { Button } from '../components/Button';
import { Checkbox, SegmentedControl } from '../components/form';
import { Icon } from '../components/Icon';
import { useMachines, useProjects } from '../store';
import { agentValues, hostKey, machineHosts, machineUser, projectsOn, sudoMachines } from './agents';
import type { AgentShare, SudoApproval, SudoShare, VaultItem } from './model';

const APPROVALS: { value: SudoApproval; label: string; title: string }[] = [
  { value: 'ask', label: 'Ask every time', title: 'You approve each command.' },
  { value: 'session', label: 'Per console session', title: 'When you approve, you may let a console run more without asking until it closes, 8 h at most.' },
  { value: 'always', label: 'Always (while the hub runs)', title: 'When you approve, you may let an agent of a project run more on that machine without asking until the hub restarts.' },
];

function SudoField({ sudo, onChange }: { sudo: SudoShare | undefined; onChange: (sudo: SudoShare | undefined) => void }) {
  const machines = useMachines();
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
      {sudo && <SudoRules sudo={sudo} onChange={(next) => put(next)} />}
    </div>
  );
}

/** What the owner may allow when approving, and which commands a grant lets through. */
function SudoRules({ sudo, onChange }: { sudo: SudoShare; onChange: (next: Partial<SudoShare>) => void }) {
  const [pattern, setPattern] = useState('');
  const approval = sudo.approval;
  const patterns = sudo.patterns ?? [];
  const put = onChange;
  const addPattern = () => {
    const p = pattern.trim();
    if (p && !patterns.includes(p)) put({ patterns: [...patterns, p] });
    setPattern('');
  };
  return (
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
  );
}

/** A sudo password item: the server it is for, matched to the hub's machines, and who may use it. */
function SudoServerShare({ item, onChange, error }: { item: VaultItem; onChange: (share: AgentShare | undefined) => void; error?: string }) {
  const machines = useMachines();
  const projects = useProjects();
  const share = item.agents;
  const host = hostKey(item.values.host ?? '');
  const user = (item.values.username ?? '').trim();
  const matched = useMemo(() => sudoMachines(item, machines), [item, machines]);
  const otherUser = host && !matched.length ? machines.filter((m) => m.kind !== 'local' && machineHosts(m).includes(host)) : [];
  const onServer = useMemo(() => new Set(projectsOn(new Set(matched.map((m) => m.id)), projects)), [matched, projects]);
  const sudo: SudoShare = share?.sudo ?? { machines: [], approval: 'ask' };
  const picked = new Set(share?.projects ?? []);
  const set = (next: Partial<AgentShare>) => onChange({ projects: [...picked], ...(share?.onServer ? { onServer: true } : {}), sudo, ...next });
  const toggle = (id: string, yes: boolean) => set({ projects: yes ? [...picked, id] : [...picked].filter((p) => p !== id) });

  return (
    <div className="vault-span vault-agents">
      <Checkbox checked={!!share} onChange={(yes) => onChange(yes ? { projects: [], onServer: true, sudo } : undefined)} label="Agents may use it for sudo" />
      {share && (
        <div className="vault-sudo" role="group" aria-label="Sudo on its server">
          <span className="field-label vault-sudo-title">
            <Icon name="shield" />
            The server in NextBoard
          </span>
          {!host ? (
            <p className="vault-note">Give the server’s IP or host name above.</p>
          ) : matched.length ? (
            <ul className="plain vault-sudo-machines" aria-label="Machines it is the sudo password of">
              {matched.map((m) => (
                <li key={m.id} className="is-on">
                  <span className="vault-sudo-match">
                    <Icon name="check" />
                    <span className="vault-sudo-who">
                      {m.name}
                      <small>{m.kind === 'local' ? 'this computer' : `${machineUser(m) || user}@${m.host || m.sshConfigHost}${hostKey(m.host || m.sshConfigHost) === host ? '' : ` (${host})`}`}</small>
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="vault-note vault-sudo-miss" role="status">
              {otherUser.length
                ? `${otherUser.map((m) => m.name).join(', ')} is at this address, but logs in as ${otherUser.map((m) => machineUser(m) || 'another user').join(', ')}, not ${user || 'this user'}: sudo asks for the password of the user who logs in.`
                : 'No machine in NextBoard is at this address yet. Add the server in Machines (as this user), and its consoles can use it.'}
            </p>
          )}
          <div className="vault-sudo-row">
            <span className="field-label">Agents of</span>
            <SegmentedControl<'server' | 'picked'>
              size="sm"
              label="Agents of"
              value={share.onServer ? 'server' : 'picked'}
              options={[
                { value: 'server', label: `Every project on this server${matched.length ? ` (${onServer.size})` : ''}` },
                { value: 'picked', label: 'Only these projects' },
              ]}
              onChange={(v) => set({ onServer: v === 'server' ? true : undefined })}
            />
          </div>
          {!share.onServer && (
            <div className="vault-agents-projects" role="group" aria-label="Projects whose agents may use it">
              {projects.map((p) => (
                <Checkbox key={p.id} checked={picked.has(p.id)} onChange={(yes) => toggle(p.id, yes)} label={p.name} />
              ))}
            </div>
          )}
          {item.noPassword && (
            <p className="vault-note" role="note">
              No password: for sudo that asks for none on this server (NOPASSWD). The hub runs sudo -n, and if sudo there does ask for a password, the command does not run.
            </p>
          )}
          <SudoRules sudo={sudo} onChange={(next) => set({ sudo: { ...sudo, ...next, ...(next.patterns && !next.patterns.length ? { patterns: undefined } : {}) } })} />
        </div>
      )}
      {error && (
        <span className="field-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

export function AgentShareField({ item, onChange, error }: { item: VaultItem; onChange: (share: AgentShare | undefined) => void; error?: string }) {
  const projects = useProjects();
  const values = useMemo(() => agentValues(item).map((v) => v.name), [item]);
  const on = !!item.agents;
  if (item.type === 'sudo') return <SudoServerShare item={item} onChange={onChange} error={error} />;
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

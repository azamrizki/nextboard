// What agents did with the vault (docs/API-vault.md, "Agent activity"): the grants that let
// sudo_run go ahead without asking, each of which can be revoked at once, and the log of every
// request, credential_run and sudo_run alike. Neither holds a value or any output.

import { useEffect, useMemo, useState } from 'react';
import { errorMessage } from '../api';
import { Button } from '../components/Button';
import { SegmentedControl } from '../components/form';
import { Icon } from '../components/Icon';
import { Modal } from '../components/Modal';
import { toast } from '../components/Toast';
import { store, useProjects } from '../store';
import { agentApi, type CredRequest, type SudoGrant } from './agents';

type Filter = 'all' | 'sudo' | 'credential' | 'masked';

const FILTERS: { value: Filter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'sudo', label: 'sudo' },
  { value: 'credential', label: 'credentials' },
  { value: 'masked', label: 'masked only' },
];

const kindOf = (r: CredRequest) => (r.kind === 'sudo' ? 'sudo' : 'credential');

function when(at: string) {
  const d = new Date(at);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString() : d.toLocaleString();
}

function left(at: string) {
  const ms = new Date(at).getTime() - Date.now();
  if (ms <= 0) return 'ends now';
  const m = Math.round(ms / 60000);
  return m >= 60 ? `ends in ${Math.floor(m / 60)} h ${m % 60} min` : `ends in ${m} min`;
}

function seconds(ms?: number) {
  if (ms === undefined) return '';
  return ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`;
}

/** How a request was let through, or not. */
function approvedText(r: CredRequest) {
  const outside = r.outside ? 'outside pattern → ' : '';
  if (r.state === 'denied') return `${outside}you · denied`;
  switch (r.approved) {
    case 'grant':
      return 'by grant';
    case 'session':
      return `${outside}you · this session`;
    case 'always':
      return `${outside}you · always`;
    case 'once':
      return `${outside}you · once`;
  }
  return r.state === 'waiting' ? 'waiting' : '—';
}

function GrantRow({ g, projectName, onRevoked }: { g: SudoGrant; projectName: string; onRevoked: () => void }) {
  const [busy, setBusy] = useState(false);
  const revoke = async () => {
    setBusy(true);
    try {
      await agentApi.revoke(g.id);
      toast.success('Revoked. The next sudo_run asks you again.');
      onRevoked();
    } catch (err) {
      toast.error(errorMessage(err));
      setBusy(false);
    }
  };
  const who = g.scope === 'session' ? `${g.agent}${g.console ? ` · console "${g.console}"` : g.handle ? ` · @${g.handle}` : ''}` : `${g.agent} · ${projectName}`;
  return (
    <li className="vault-grant">
      <Icon name="shield" />
      <span>
        <strong>{who}</strong>
        <small>{g.scope === 'session' ? 'this console session' : 'always, until the hub restarts'}</small>
      </span>
      <span>
        {projectName}
        <small>project</small>
      </span>
      <span>
        {g.machine}
        {g.user !== 'root' ? ` as ${g.user}` : ''}
        <small>{g.patterns?.length ? `only: ${g.patterns.join(', ')}` : g.itemName}</small>
      </span>
      <span>
        {g.uses === 1 ? '1 use' : `${g.uses} uses`}
        <small>{g.expiresAt ? left(g.expiresAt) : `since ${when(g.createdAt)}`}</small>
      </span>
      <Button size="sm" variant="danger-ghost" loading={busy} onClick={() => void revoke()}>
        Revoke
      </Button>
    </li>
  );
}

export function AgentActivityDialog({ onClose }: { onClose: () => void }) {
  const projects = useProjects();
  const [log, setLog] = useState<CredRequest[] | null>(null);
  const [grants, setGrants] = useState<SudoGrant[]>([]);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [project, setProject] = useState('');
  const [machine, setMachine] = useState('');
  const [open, setOpen] = useState('');

  const load = useMemo(
    () => () => {
      Promise.all([agentApi.log(500), agentApi.grants()])
        .then(([l, g]) => {
          setLog(l.items ?? []);
          setGrants(g.items ?? []);
          setError('');
        })
        .catch((err) => setError(errorMessage(err)));
    },
    [],
  );
  useEffect(() => {
    load();
    const off = store.onEvent((ev) => {
      if (ev.type === 'credentialRequest' || ev.type === 'sudoGrant' || ev.type === 'snapshot') load();
    });
    return off;
  }, [load]);

  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? id;
  const machines = [...new Set((log ?? []).map((r) => r.machine))].sort();
  const shown = (log ?? []).filter(
    (r) =>
      (filter === 'all' || (filter === 'masked' ? (r.masked ?? 0) > 0 : kindOf(r) === filter)) && (!project || r.projectId === project) && (!machine || r.machine === machine),
  );
  const detail = shown.find((r) => r.id === open);

  return (
    <Modal title="Agent activity" icon="activity" size="lg" onClose={onClose}>
      <div className="vault-activity">
        <div className="vault-activity-filters">
          <SegmentedControl size="sm" label="Show" value={filter} options={FILTERS} onChange={setFilter} />
          <select className="control" aria-label="Machine" value={machine} onChange={(e) => setMachine(e.target.value)}>
            <option value="">All machines</option>
            {machines.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
          <select className="control" aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)}>
            <option value="">All projects</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
        {error && (
          <div className="alert" role="alert">
            {error}
          </div>
        )}
        <section className="vault-activity-grants" aria-label="Active grants">
          <p className="vault-note">
            <strong>Active grants</strong> · the sudo password is held in the hub's memory only while one of these is active.
          </p>
          {grants.length ? (
            <ul className="plain">
              {grants.map((g) => (
                <GrantRow key={g.id} g={g} projectName={projectName(g.projectId)} onRevoked={load} />
              ))}
            </ul>
          ) : (
            <p className="vault-note">None: every sudo_run asks you.</p>
          )}
        </section>
        {log === null ? (
          <p className="vault-note">Loading…</p>
        ) : shown.length === 0 ? (
          <p className="vault-note">Nothing here yet.</p>
        ) : (
          <div className="vault-activity-table">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Kind</th>
                  <th>Agent</th>
                  <th>Project</th>
                  <th>Machine</th>
                  <th>Command</th>
                  <th>Approved</th>
                  <th>Result</th>
                  <th>Masked</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.id} className={r.id === open ? 'is-open' : ''} onClick={() => setOpen(r.id === open ? '' : r.id)}>
                    <td className="tabular">{when(r.createdAt)}</td>
                    <td>
                      <span className={`vault-activity-kind is-${kindOf(r)}`}>{kindOf(r)}</span>
                    </td>
                    <td>{r.agent}</td>
                    <td>{projectName(r.projectId)}</td>
                    <td>{r.machine}</td>
                    <td>
                      <button type="button" className="vault-activity-command" aria-expanded={r.id === open} title={r.command}>
                        {r.command}
                      </button>
                    </td>
                    <td>{approvedText(r)}</td>
                    <td>
                      {r.state === 'done' ? (
                        <>
                          <span className={`vault-activity-exit ${r.exitCode === 0 ? 'is-ok' : 'is-bad'}`}>exit {r.exitCode}</span> {seconds(r.durationMs)}
                        </>
                      ) : (
                        <span className="vault-activity-exit">{r.state}</span>
                      )}
                    </td>
                    <td className="tabular">{r.masked ? <span className="vault-activity-masked">{r.masked}</span> : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {detail && (
          <div className="vault-activity-detail">
            <dl className="vault-approve-facts">
              <dt>Request</dt>
              <dd>
                <code>{detail.id}</code>
              </dd>
              <dt>Item</dt>
              <dd>
                {detail.uses.map((u) => u.name).join(', ')}
                {kindOf(detail) === 'sudo' ? ` → sudo on ${detail.machine} as ${detail.user || 'root'}` : ''}
              </dd>
              <dt>Console</dt>
              <dd>
                {detail.agent}
                {detail.console ? ` "${detail.console}"` : detail.handle ? ` @${detail.handle}` : ''} · <code>{detail.cwd}</code>
              </dd>
              <dt>Why</dt>
              <dd>{detail.why}</dd>
              {detail.note && (
                <>
                  <dt>Note</dt>
                  <dd>{detail.note}</dd>
                </>
              )}
              <dt>By</dt>
              <dd>{detail.by || '—'}</dd>
            </dl>
            {(detail.masked ?? 0) > 0 && (
              <div className="alert warning" role="note">
                <Icon name="eyeOff" />
                <span>
                  A value showed up in this output {detail.masked === 1 ? 'once' : `${detail.masked} times`} and was masked before the agent read it. Whatever printed it is worth fixing. The output itself is never stored.
                </span>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

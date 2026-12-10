// An agent asks to run a command with a credential (agents.ts): a pill while a request waits, and
// the dialog that approves it. Approving opens the item here, in this tab, checks that its blob
// still shares it with that project, and sends only the values the command asked for. A sudo_run
// request is one too: its value is the item's password, for sudo on the console's machine, and
// the owner may let more commands go ahead without asking, as far as the item allows.

import { useEffect, useMemo, useState } from 'react';
import { errorMessage } from '../api';
import { Button } from '../components/Button';
import { TextField } from '../components/form';
import { Icon } from '../components/Icon';
import { Menu, type MenuEntry } from '../components/Menu';
import { Modal } from '../components/Modal';
import { toast } from '../components/Toast';
import { store, useMachines, useProject, useProjects } from '../store';
import { agentApi, agentValues, grantScopes, onOpenCredentialRequest, sharedWith, sudoOn, type CredRequest, type CredUse, type GrantScope, type HubView } from './agents';
import { ResetDialog } from './Dialogs';
import { VaultGate } from './Gate';
import type { VaultItem } from './model';
import { touchVault, useVault } from './store';

/** The shortest value the hub can hide from the output (vault.MinCensored). */
const MIN_VALUE = 4;

const who = (r: CredRequest) => (r.handle ? `@${r.handle.replace(/^@/, '')}` : r.agent || 'An agent');

const isSudo = (r: CredRequest) => r.kind === 'sudo';

/** What the pill and the dialog's title say an agent asks for. */
const asks = (r: CredRequest) => (isSudo(r) ? `asks to run a command as ${r.user || 'root'}` : 'asks to use a credential');

const ENDED: Record<string, string> = {
  running: 'You approved it. The command is running.',
  done: 'It ran.',
  denied: 'It was denied.',
  expired: 'Nobody approved it in time.',
  failed: 'It could not run.',
};

function minutes(ms: number) {
  const m = Math.round(ms / 60000);
  return m >= 1 ? `${m} min` : `${Math.round(ms / 1000)} s`;
}

interface Resolved {
  use: CredUse;
  item?: VaultItem;
  value?: string;
  problem?: string;
}

/** Each value the command asked for, as the vault says it is now, not as the hub's catalog says. */
function resolve(r: CredRequest, items: VaultItem[], projectName: string, hub: HubView): Resolved[] {
  return r.uses.map((use) => {
    const item = items.find((x) => x.id === use.item);
    if (!item || item.deletedAt) return { use, problem: 'Not in the vault any more.' };
    if (!sharedWith(item, r.projectId, hub)) return { use, item, problem: `Not shared with agents of ${projectName}.` };
    if (!isSudo(r) && item.type === 'sudo') return { use, item, problem: 'A sudo password goes to sudo on its server, never into a command.' };
    if (isSudo(r) && !sudoOn(item, r.machineId, hub.machines)) return { use, item, problem: `Not the sudo password of ${r.machine} any more.` };
    const v = agentValues(item).find((x) => x.name.toLowerCase() === use.value.toLowerCase());
    if (!v) return { use, item, problem: `Has no ${use.value} any more.` };
    if (isSudo(r) && item.type === 'sudo' && !v.value) return r.noPassword ? { use, item, value: '' } : { use, item, problem: 'Its password is empty now: the agent should ask again.' };
    if (isSudo(r) && r.noPassword) return { use, item, problem: 'It has a password now: the agent should ask again.' };
    if (v.value.length < MIN_VALUE) return { use, item, problem: `Too short to hide from the output (under ${MIN_VALUE} characters).` };
    if (isSudo(r) && /[\r\n\0]/.test(v.value)) return { use, item, problem: 'sudo takes a password of one line.' };
    return { use, item, value: v.value };
  });
}

function ApproveDialog({ request: r, onClose }: { request: CredRequest; onClose: () => void }) {
  const v = useVault();
  const project = useProject(r.projectId);
  const projectName = project?.name ?? 'this project';
  const [busy, setBusy] = useState<'' | 'allow' | 'deny'>('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [reset, setReset] = useState(false);
  const unlocked = v.status === 'unlocked';
  const machines = useMachines();
  const projects = useProjects();
  const resolved = useMemo(() => (unlocked ? resolve(r, v.items, projectName, { machines, projects }) : []), [unlocked, r, v.items, projectName, machines, projects]);
  const blocked = resolved.some((x) => x.problem);
  const waiting = r.state === 'waiting';
  const sudo = isSudo(r);
  const runsAs = r.user || 'root';
  // the grants the item's blob allows, not what the hub's catalog says
  const scopes = sudo && unlocked && resolved[0]?.item ? grantScopes(sudoOn(resolved[0].item, r.machineId, machines)?.approval) : (['once'] as GrantScope[]);

  const allow = async (scope: GrantScope = 'once') => {
    setBusy('allow');
    setError('');
    try {
      await agentApi.approve(
        r.id,
        resolved.map((x) => x.value ?? ''),
        scope,
      );
      toast.success(
        scope === 'session'
          ? 'Approved for this console until it closes. Revoke it in Agent activity.'
          : scope === 'always'
            ? 'Approved until the hub restarts. Revoke it in Agent activity.'
            : 'Approved once. The agent gets the output with the values hidden.',
      );
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy('');
    }
  };
  const deny = async () => {
    setBusy('deny');
    setError('');
    try {
      await agentApi.deny(r.id, note.trim());
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy('');
    }
  };

  const more: MenuEntry[] = [
    { label: 'Allow once', title: 'Only this command.', onSelect: () => void allow('once') },
    ...(scopes.includes('session')
      ? [{ label: 'Allow for this console session', title: `Commands from this console on ${r.machine} run without asking until it closes, 8 h at most.`, onSelect: () => void allow('session') }]
      : []),
    ...(scopes.includes('always')
      ? [{ label: `Always for ${r.agent} · ${projectName} on ${r.machine}`, title: 'Until the hub restarts. Revoke it in Agent activity.', onSelect: () => void allow('always') }]
      : []),
  ];

  return (
    <Modal
      title={`${who(r)} ${asks(r)}`}
      icon={sudo ? 'shield' : 'key'}
      size="md"
      onClose={onClose}
      footer={
        waiting ? (
          <>
            <Button variant={sudo ? 'danger-ghost' : undefined} onClick={() => void deny()} loading={busy === 'deny'} disabled={!!busy}>
              Deny
            </Button>
            <span className="vault-approve-split">
              <Button variant="primary" onClick={() => void allow()} loading={busy === 'allow'} disabled={!!busy || !unlocked || blocked}>
                Allow once
              </Button>
              {sudo && scopes.length > 1 && !busy && unlocked && !blocked && <Menu label="More ways to allow" icon="chevronDown" items={more} />}
            </span>
          </>
        ) : (
          <Button onClick={onClose}>Close</Button>
        )
      }
    >
      <div className="vault-approve" onPointerDownCapture={touchVault} onKeyDownCapture={touchVault}>
        {!waiting && (
          <div className="alert" role="status">
            {ENDED[r.state] ?? r.state}
            {r.state === 'done' && r.exitCode !== undefined ? ` Exit code ${r.exitCode}.` : ''}
          </div>
        )}
        <dl className="vault-approve-facts">
          <dt>Agent</dt>
          <dd>
            {who(r)}
            {r.agent ? ` · ${r.agent}` : ''}
            {r.console ? ` · console "${r.console}"` : ''}
          </dd>
          <dt>Project</dt>
          <dd>{project?.name ?? r.projectId}</dd>
          {sudo ? (
            <>
              <dt>Machine</dt>
              <dd>
                {r.machine} {r.target && <code>{r.target}</code>}
              </dd>
              <dt>Folder</dt>
              <dd>
                <code>{r.cwd}</code>
              </dd>
            </>
          ) : (
            <>
              <dt>Runs on</dt>
              <dd>
                {r.machine}, in <code>{r.cwd}</code>
              </dd>
            </>
          )}
          <dt>Why</dt>
          <dd>{r.why}</dd>
          <dt>Time limit</dt>
          <dd>{minutes(r.timeoutMs)}</dd>
        </dl>
        <div className="vault-approve-block">
          <span className="field-label">
            Command{sudo && <span className="vault-approve-root">runs as {runsAs}</span>}
          </span>
          <pre className="vault-approve-command">{r.command}</pre>
        </div>
        {sudo && r.outside && waiting && (
          <div className="alert" role="note">
            A grant covers this agent on {r.machine}, but this command matches none of its patterns.
          </div>
        )}
        {sudo ? (
          (unlocked ? resolved : r.uses.map((use) => ({ use }) as Resolved)).map((x, i) => (
            <div key={i} className={`vault-approve-flow ${x.problem ? 'is-problem' : ''}`}>
              <Icon name="lock" />
              <span>
                {r.noPassword ? (
                  <>
                    <strong>{x.item?.name ?? x.use.name}</strong> → no password (NOPASSWD) → sudo on {r.machine}. If sudo there asks for one, the command does not run.
                  </>
                ) : (
                  <>
                    <strong>{x.item?.name ?? x.use.name}</strong> → password → sudo on {r.machine}. The command itself gets no input and no password.
                  </>
                )}
                {x.problem && <span className="vault-approve-problem"> {x.problem}</span>}
              </span>
            </div>
          ))
        ) : (
          <div className="vault-approve-block">
            <span className="field-label">It gets</span>
            <ul className="plain vault-approve-uses">
              {(unlocked ? resolved : r.uses.map((use) => ({ use }) as Resolved)).map((x, i) => (
                <li key={i} className={x.problem ? 'is-problem' : ''}>
                  <span>
                    <strong>{x.item?.name ?? x.use.name}</strong> · {x.use.value}{' '}
                    {x.use.env ? (
                      <>
                        as <code>{x.use.env}</code>
                      </>
                    ) : (
                      'on its standard input'
                    )}
                  </span>
                  {x.problem && <span className="vault-approve-problem">{x.problem}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
        {waiting && !unlocked && <VaultGate v={v} onReset={() => setReset(true)} />}
        {waiting && unlocked && (
          <>
            <div className="alert warning" role="note">
              <Icon name="alert" />
              <span>
                {sudo
                  ? `Allow only a command you understand: it runs as ${runsAs} and can change anything on ${r.machine}. A script it runs runs as it is now, and agents can change scripts.`
                  : 'Allow only a command you understand. The agent gets its output with these values hidden, but a script it runs, like one in package.json, runs as it is now, and agents can change scripts.'}
              </span>
            </div>
            <TextField label="Tell the agent why, if you deny it" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />
          </>
        )}
        {error && (
          <div className="alert" role="alert">
            {error}
          </div>
        )}
      </div>
      {reset && <ResetDialog count={null} onClose={() => setReset(false)} />}
    </Modal>
  );
}

/** Mounted once while logged in: the pill and, when asked for, the dialog. */
export function CredentialRequests() {
  const [items, setItems] = useState<CredRequest[]>([]);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      agentApi
        .requests()
        .then((res) => alive && setItems(res.items ?? []))
        .catch(() => undefined);
    void load();
    const off = store.onEvent((ev) => {
      if (ev.type === 'credentialRequest' || ev.type === 'snapshot') void load();
    });
    const offOpen = onOpenCredentialRequest((id) => setOpen(id ?? ''));
    return () => {
      alive = false;
      off();
      offOpen();
    };
  }, []);

  const waiting = items.filter((r) => r.state === 'waiting');
  // '' is "the oldest one waiting"; a request that ended stays open with what became of it.
  const current = open === null ? undefined : open === '' ? waiting[0] : items.find((r) => r.id === open);

  return (
    <>
      {waiting.length > 0 && !current && (
        <button type="button" className="vault-request-pill" onClick={() => setOpen(waiting[0].id)}>
          <Icon name="key" />
          <span>
            {who(waiting[0])} {asks(waiting[0])}
            {waiting.length > 1 ? ` (+${waiting.length - 1})` : ''}
          </span>
        </button>
      )}
      {current && <ApproveDialog key={current.id} request={current} onClose={() => setOpen(null)} />}
    </>
  );
}

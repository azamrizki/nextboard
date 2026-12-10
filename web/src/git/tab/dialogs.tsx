// The Git tab's dialogs: a name (new branch, tag, rename), Merge and Rebase as Fork asks them
// (the strategy, and the git command that will run), Stash, the upstream of a branch, and the
// confirmations of what cannot be undone (a forced delete, a remote branch, a tag).

import { useState, type ReactNode } from 'react';
import { Button } from '../../components/Button';
import { Icon } from '../../components/Icon';
import { Modal } from '../../components/Modal';
import { gitError } from '../common';
import { mergeCommand } from './model';

/** Runs the dialog's action: busy while it runs, its error under the form, closed when done. */
function useRun(onClose: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      onClose();
    } catch (err) {
      setError(gitError(err));
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function Footer({ busy, cta, disabled, danger, onClose, onGo }: { busy: boolean; cta: string; disabled?: boolean; danger?: boolean; onClose: () => void; onGo: () => void }) {
  return (
    <>
      <Button variant="secondary" disabled={busy} onClick={onClose}>
        Cancel
      </Button>
      <Button variant={danger ? 'danger' : 'primary'} loading={busy} disabled={disabled} onClick={onGo}>
        {cta}
      </Button>
    </>
  );
}

const ErrorLine = ({ error }: { error: string }) =>
  error ? (
    <p className="field-error" role="alert">
      {error}
    </p>
  ) : null;

/** A name: a new branch or tag, a branch renamed. `check` is an optional tick under it. */
export function NameDialog({
  title,
  label,
  cta,
  initial = '',
  check,
  children,
  onSave,
  onClose,
}: {
  title: string;
  label: string;
  cta: string;
  initial?: string;
  check?: { label: string; initial: boolean };
  children?: ReactNode;
  onSave: (name: string, checked: boolean) => Promise<unknown>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial);
  const [checked, setChecked] = useState(check?.initial ?? false);
  const { busy, error, run } = useRun(onClose);
  const ok = !!name.trim() && !/\s/.test(name.trim()) && name.trim() !== initial;
  const go = () => ok && void run(() => onSave(name.trim(), checked));
  return (
    <Modal title={title} size="sm" onClose={() => !busy && onClose()} footer={<Footer busy={busy} cta={cta} disabled={!ok} onClose={onClose} onGo={go} />}>
      {children}
      <label className="field">
        <span className="field-label">{label}</span>
        <input
          className="control mono"
          aria-label={label}
          value={name}
          autoFocus
          spellCheck={false}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') go();
          }}
        />
      </label>
      {/\s/.test(name.trim()) && <p className="field-hint">No spaces in a name.</p>}
      {check && (
        <label className="check">
          <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          <span>{check.label}</span>
        </label>
      )}
      <ErrorLine error={error} />
    </Modal>
  );
}

export type MergeStrategy = 'default' | 'noff' | 'squash';

const STRATEGIES: { id: MergeStrategy; title: string; text: string }[] = [
  { id: 'default', title: 'Default', text: 'Fast-forward when possible, otherwise a merge commit.' },
  { id: 'noff', title: 'No fast-forward', text: 'Always make a merge commit, so the branch stays visible in the graph.' },
  { id: 'squash', title: 'Squash', text: 'One set of changes, staged; you write the commit.' },
];

/** A branch or commit picked from a list, when the dialog was opened without one. */
function RefPicker({ label, value, options, onChange }: { label: string; value: string; options: string[]; onChange: (v: string) => void }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      <select className="control mono" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        {!value && <option value="">Pick a branch…</option>}
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Merge a branch (or commit) into the current branch, with the strategy and the command shown. */
export function MergeDialog({
  from: initial,
  into,
  options,
  changed,
  onMerge,
  onClose,
}: {
  from: string;
  into: string;
  options: string[];
  changed: number;
  onMerge: (from: string, strategy: MergeStrategy) => Promise<unknown>;
  onClose: () => void;
}) {
  const [from, setFrom] = useState(initial);
  const [strategy, setStrategy] = useState<MergeStrategy>('default');
  const { busy, error, run } = useRun(onClose);
  return (
    <Modal
      title={`Merge into ${into || 'HEAD'}`}
      icon="branch"
      size="md"
      className="gt-dialog"
      onClose={() => !busy && onClose()}
      footer={<Footer busy={busy} cta="Merge" disabled={!from} onClose={onClose} onGo={() => void run(() => onMerge(from, strategy))} />}
    >
      {initial ? (
        <p className="gt-dialog-refs">
          <span className="text-3">From</span> <code className="gt-dialog-ref">{from}</code> <span className="text-3">into</span> <code className="gt-dialog-ref is-current">{into || 'HEAD'}</code>
        </p>
      ) : (
        <RefPicker label="Branch to merge" value={from} options={options} onChange={setFrom} />
      )}
      <div className="gt-choices" role="radiogroup" aria-label="Strategy">
        {STRATEGIES.map((s) => (
          <label key={s.id} className={`gt-choice ${strategy === s.id ? 'is-on' : ''}`}>
            <input type="radio" name="merge-strategy" checked={strategy === s.id} onChange={() => setStrategy(s.id)} />
            <span>
              <strong>{s.title}</strong>
              <span className="text-3">{s.text}</span>
            </span>
          </label>
        ))}
      </div>
      {from && <code className="gt-command">{mergeCommand(from, strategy)}</code>}
      {changed > 0 && (
        <p className="gt-note">
          <Icon name="info" /> {changed} uncommitted {changed === 1 ? 'change' : 'changes'}: git stops if the merge would overwrite one.
        </p>
      )}
      <ErrorLine error={error} />
    </Modal>
  );
}

/** Rebase the current branch onto a branch or commit (not interactive), stashing first when asked. */
export function RebaseDialog({
  onto: initial,
  current,
  options,
  changed,
  onRebase,
  onClose,
}: {
  onto: string;
  current: string;
  options: string[];
  changed: number;
  onRebase: (onto: string, autostash: boolean) => Promise<unknown>;
  onClose: () => void;
}) {
  const [onto, setOnto] = useState(initial);
  const [autostash, setAutostash] = useState(changed > 0);
  const { busy, error, run } = useRun(onClose);
  return (
    <Modal
      title={`Rebase ${current || 'HEAD'}`}
      icon="branch"
      size="md"
      className="gt-dialog"
      onClose={() => !busy && onClose()}
      footer={<Footer busy={busy} cta="Rebase" disabled={!onto} onClose={onClose} onGo={() => void run(() => onRebase(onto, autostash))} />}
    >
      {initial ? (
        <p className="gt-dialog-refs">
          <code className="gt-dialog-ref is-current">{current || 'HEAD'}</code> <span className="text-3">onto</span> <code className="gt-dialog-ref">{onto}</code>
        </p>
      ) : (
        <RefPicker label="Rebase onto" value={onto} options={options} onChange={setOnto} />
      )}
      <p className="text-2">The commits of {current || 'HEAD'} that are not in {onto || 'the other branch'} are made again on top of it. A conflict stops the rebase: settle it, then Continue, Skip or Abort.</p>
      <label className="check">
        <input type="checkbox" checked={autostash} onChange={(e) => setAutostash(e.target.checked)} />
        <span>Stash my changes first, and put them back after</span>
      </label>
      {onto && <code className="gt-command">git rebase {autostash ? '--autostash ' : ''}{onto}</code>}
      <ErrorLine error={error} />
    </Modal>
  );
}

/** Stash the uncommitted changes, with a message. */
export function StashDialog({ onStash, onClose }: { onStash: (message: string, untracked: boolean) => Promise<unknown>; onClose: () => void }) {
  const [message, setMessage] = useState('');
  const [untracked, setUntracked] = useState(true);
  const { busy, error, run } = useRun(onClose);
  const go = () => void run(() => onStash(message.trim(), untracked));
  return (
    <Modal title="Stash changes" icon="archive" size="sm" onClose={() => !busy && onClose()} footer={<Footer busy={busy} cta="Stash" onClose={onClose} onGo={go} />}>
      <label className="field">
        <span className="field-label">Message</span>
        <input
          className="control"
          aria-label="Stash message"
          placeholder="Optional"
          value={message}
          autoFocus
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') go();
          }}
        />
      </label>
      <label className="check">
        <input type="checkbox" checked={untracked} onChange={(e) => setUntracked(e.target.checked)} />
        <span>Include new files</span>
      </label>
      <ErrorLine error={error} />
    </Modal>
  );
}

/** The upstream of a branch: one of the remote branches, or none. */
export function UpstreamDialog({ branch, current, options, onSave, onClose }: { branch: string; current: string; options: string[]; onSave: (upstream: string) => Promise<unknown>; onClose: () => void }) {
  const [value, setValue] = useState(current);
  const { busy, error, run } = useRun(onClose);
  return (
    <Modal title={`Upstream of ${branch}`} icon="cloud" size="sm" onClose={() => !busy && onClose()} footer={<Footer busy={busy} cta="Save" disabled={value === current} onClose={onClose} onGo={() => void run(() => onSave(value))} />}>
      <label className="field">
        <span className="field-label">Upstream branch</span>
        <select className="control mono" aria-label="Upstream branch" value={value} onChange={(e) => setValue(e.target.value)}>
          <option value="">None</option>
          {options.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      </label>
      <ErrorLine error={error} />
    </Modal>
  );
}

/** Delete a local branch: git keeps one that is not merged unless forced. */
export function DeleteBranchDialog({ name, onDelete, onClose }: { name: string; onDelete: (force: boolean) => Promise<unknown>; onClose: () => void }) {
  const [force, setForce] = useState(false);
  const { busy, error, run } = useRun(onClose);
  return (
    <Modal
      title={`Delete ${name}?`}
      icon="trash"
      tone="danger"
      size="sm"
      onClose={() => !busy && onClose()}
      footer={<Footer busy={busy} cta="Delete" danger onClose={onClose} onGo={() => void run(() => onDelete(force))} />}
    >
      <p>The branch goes from this repository. Its remote branch, if any, stays.</p>
      <label className="check">
        <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
        <span>Delete it even when it is not merged (its commits may be lost)</span>
      </label>
      <ErrorLine error={error} />
    </Modal>
  );
}

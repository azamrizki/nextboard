// The parts of a project (docs/API-board.md §1, ROADMAP #49): the folders one project spans on
// one machine or several, such as a backend on one server and a frontend on another. Each change
// is saved as it is made; folders on disk are never touched. Every part is equal (v0.9.0-beta.2):
// any one can be renamed, moved, split off or removed while one is left; the order is only the
// order they are shown in. A part's name is its folder's name in the project root.

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, errorMessage } from '../api';
import { machineReady, machineStatus } from '../board/sessionStatus';
import { Button } from '../components/Button';
import { FolderBrowser } from '../components/FolderBrowser';
import { Checkbox, Field, SelectField, TextField } from '../components/form';
import { Icon } from '../components/Icon';
import { Modal } from '../components/Modal';
import { NAME_MAX } from '../components/ProjectBar';
import { toast } from '../components/Toast';
import { partErrorText, partNameProblem, projectParts } from '../lib/parts';
import type { Project, ProjectPart, Session } from '../lib/types';
import { store, useMachines, useSessions } from '../store';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { FolderPath } from './FolderPath';
import { MergeDialog } from './MergeDialog';

/** A part change refused by the hub, said plainly: last_part, bad_part_name, name_conflict, part_busy… */
export function partError(err: unknown): string {
  return err instanceof ApiError ? partErrorText(err.code, errorMessage(err)) : errorMessage(err);
}

export function PartsDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const machines = useMachines();
  const parts = projectParts(project);
  const machineName = (id: string) => machines.find((m) => m.id === id)?.name ?? id;
  const [busy, setBusy] = useState('');
  const [merging, setMerging] = useState(false);
  const [splitting, setSplitting] = useState<ProjectPart | null>(null);
  // a part with consoles in it: they are closed first, when the owner says so (the hub keeps a
  // part that consoles work in: 409 part_busy)
  const [removing, setRemoving] = useState<{ part: ProjectPart; consoles: Session[] } | null>(null);
  const sessions = useSessions();
  const consolesIn = (pt: ProjectPart) => sessions.filter((s) => s.projectId === project.id && s.partId === pt.id);

  /** Runs one change and takes the project the hub answers with. */
  const change = async (what: string, run: () => Promise<Project>) => {
    setBusy(what);
    try {
      store.upsertProject(await run());
      return true;
    } catch (err) {
      toast.error(partError(err));
      return false;
    } finally {
      setBusy('');
    }
  };

  return (
    <Modal
      title={`Parts of ${project.name}`}
      icon="layers"
      size="md"
      onClose={onClose}
      help="Folders and their files stay on disk. Memory, the lead, boards and tasks stay one for the whole project."
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <p className="parts-intro">
        One project can span folders on several machines: a backend on one server, a frontend on another. A console works in one part, or at the project root, where it reaches every part. In a read-only part agents only read and search.
      </p>
      {parts.length > 1 && (
        <SelectField
          label="Agents in parts on other machines"
          value={project.partAccess ?? ''}
          disabled={!!busy}
          hint="An agent works fully in its own part and in the other parts on its machine. In parts on other machines it reads and searches, or changes and runs commands too. A read-only part stays read only."
          onChange={(e) => void change('access', () => api.updateProject(project.id, { partAccess: e.target.value }))}
        >
          <option value="">Read only</option>
          <option value="full">Full access</option>
        </SelectField>
      )}
      <ul className="part-list" aria-label={`Parts of ${project.name}`}>
        {parts.map((pt, i) => (
          <PartRow
            key={pt.id}
            part={pt}
            first={i === 0}
            last={i === parts.length - 1}
            only={parts.length === 1}
            busy={!!busy}
            machine={machineName(pt.machineId)}
            onRename={(name) => change('rename', () => api.updatePart(project.id, pt.id, { name }))}
            onReadOnly={(readOnly) => change('readOnly', () => api.updatePart(project.id, pt.id, { readOnly }))}
            onMove={(index) => void change('move', () => api.updatePart(project.id, pt.id, { index }))}
            onRemove={() => {
              const consoles = consolesIn(pt);
              if (consoles.length) setRemoving({ part: pt, consoles });
              else void change('remove', () => api.deletePart(project.id, pt.id));
            }}
            onBlocked={(blocked) => change('blocked', () => api.updatePart(project.id, pt.id, { blocked }))}
            onSplit={() => setSplitting(pt)}
            index={i}
          />
        ))}
      </ul>
      <div className="parts-merge">
        <Button variant="ghost" size="sm" icon="layers" onClick={() => setMerging(true)}>
          Merge another project into this one…
        </Button>
      </div>
      <AddPart project={project} onAdded={(p) => store.upsertProject(p)} />
      {merging && <MergeDialog project={project} onClose={() => setMerging(false)} />}
      {removing && (
        <ConfirmDialog
          title={`Close ${removing.consoles.length === 1 ? 'the console' : `${removing.consoles.length} consoles`} in ${removing.part.name} and remove it?`}
          confirmLabel="Close and remove"
          danger
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            for (const s of removing.consoles) {
              try {
                await api.deleteSession(s.id);
              } catch (err) {
                if (!(err instanceof ApiError && err.status === 404)) throw new Error(`Could not close ${s.handle ? `@${s.handle}` : s.name}: ${errorMessage(err)}`);
              }
              store.removeSession(s.id);
            }
            try {
              store.upsertProject(await api.deletePart(project.id, removing.part.id));
            } catch (err) {
              throw new Error(partError(err));
            }
          }}
        >
          <p>
            {removing.consoles.length === 1 ? 'This console works' : 'These consoles work'} in <strong>{removing.part.name}</strong>, so {removing.consoles.length === 1 ? 'it closes' : 'they close'} first:
          </p>
          <ul className="part-consoles">
            {removing.consoles.map((s) => (
              <li key={s.id}>{s.handle ? `@${s.handle}` : s.name}</li>
            ))}
          </ul>
          <p>What runs in them stops. An agent’s conversation stays saved by its CLI, so it can be resumed later from a new console. The part’s folder stays on disk.</p>
        </ConfirmDialog>
      )}
      {splitting && (
        <ConfirmDialog
          title={`Make ${splitting.name} a project of its own?`}
          confirmLabel="Split it off"
          onClose={() => setSplitting(null)}
          onConfirm={async () => {
            try {
              const r = await api.splitPart(project.id, splitting.id);
              store.upsertProject(r.from);
              store.upsertProject(r.project);
              toast.success(`${r.project.name} is a project of its own now.`);
            } catch (err) {
              throw new Error(partError(err));
            }
          }}
        >
          <p>
            <strong>{splitting.name}</strong> becomes a project with one empty board, in the same group and with the same tags. Its review and local history go with it. Boards, memory and monitors stay here. Close the terminals in it first.
          </p>
        </ConfirmDialog>
      )}
    </Modal>
  );
}

function PartRow({
  part,
  first,
  last,
  only,
  busy,
  machine,
  index,
  onRename,
  onReadOnly,
  onMove,
  onRemove,
  onBlocked,
  onSplit,
}: {
  part: ProjectPart;
  first: boolean;
  last: boolean;
  /** The project's one part: it stays (a project keeps at least one). */
  only: boolean;
  busy: boolean;
  machine: string;
  index: number;
  onRename: (name: string) => Promise<boolean>;
  onReadOnly: (on: boolean) => Promise<boolean>;
  onMove: (index: number) => void;
  onRemove: () => void;
  onBlocked: (list: string[]) => Promise<boolean>;
  onSplit: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const blocked = part.blocked ?? [];
  const saveBlocked = async () => {
    if (await onBlocked(draft.split('\n').map((l) => l.trim()).filter(Boolean))) setEditing(false);
  };
  const [name, setName] = useState(part.name);
  // renamed in another tab or on another device: the field follows unless it was typed in, so
  // that leaving it never writes the old name back
  const edited = useRef(false);
  useEffect(() => {
    if (!edited.current) setName(part.name);
  }, [part.name]);
  // shown at once, and back if the hub refuses
  const [readOnly, setReadOnly] = useState(!!part.readOnly);
  useEffect(() => setReadOnly(!!part.readOnly), [part.readOnly]);
  const toggleReadOnly = async (on: boolean) => {
    setReadOnly(on);
    if (!(await onReadOnly(on))) setReadOnly(!on);
  };
  const [nameError, setNameError] = useState('');
  const save = async () => {
    if (!edited.current) return;
    edited.current = false;
    const v = name.trim().slice(0, NAME_MAX);
    if (!v || v === part.name) {
      setNameError('');
      return setName(part.name);
    }
    // a part's name is a folder name in the project root: said here, before the hub refuses it
    const problem = partNameProblem(v);
    if (problem) {
      edited.current = true; // the draft stays, with what is wrong with it
      setNameError(problem);
      return;
    }
    setNameError('');
    if (!(await onRename(v))) setName(part.name);
  };
  return (
    <li className={`part-row${readOnly ? ' is-read-only' : ''}`}>
      <div className="part-main">
        <input
          className="control control-sm part-name"
          value={name}
          maxLength={NAME_MAX}
          aria-label={`Name of part ${part.name}`}
          aria-invalid={nameError ? true : undefined}
          aria-describedby={nameError ? `part-name-err-${part.id}` : undefined}
          onChange={(e) => {
            edited.current = true;
            setName(e.target.value);
            if (nameError) setNameError('');
          }}
          onBlur={() => void save()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            if (e.key === 'Escape') {
              e.stopPropagation();
              edited.current = false;
              setName(part.name);
              setNameError('');
            }
          }}
        />
        <FolderPath lead={`${machine} · `} path={part.path} />
        {nameError && (
          <span className="field-error" id={`part-name-err-${part.id}`}>
            <Icon name="alertCircle" />
            {nameError}
          </span>
        )}
      </div>
      <div className="part-actions">
        <span title="Agents only read and search here. Your own terminals can do anything.">
          <Checkbox label="Read-only" checked={readOnly} disabled={busy} onChange={(on) => void toggleReadOnly(on)} />
        </span>
        <Button variant="ghost" size="sm" icon="arrowUp" iconOnly aria-label={`Move ${part.name} up`} title={`Move ${part.name} up: the order is only how parts are shown`} disabled={busy || first} onClick={() => onMove(index - 1)} />
        <Button variant="ghost" size="sm" icon="chevronDown" iconOnly aria-label={`Move ${part.name} down`} disabled={busy || last} onClick={() => onMove(index + 1)} />
        <Button
          variant={blocked.length ? 'secondary' : 'ghost'}
          size="sm"
          icon="lock"
          iconOnly
          aria-label={`Blocked commands of ${part.name}`}
          aria-expanded={editing}
          title={blocked.length ? `Blocked here: ${blocked.join(', ')}` : 'Commands that need your approval in this part'}
          disabled={busy}
          onClick={() => {
            setDraft(blocked.join('\n'));
            setEditing(!editing);
          }}
        />
        <Button variant="ghost" size="sm" icon="arrowUpRight" iconOnly aria-label={`Split ${part.name} off`} title={only ? 'A project keeps at least one part' : `Make ${part.name} a project of its own`} disabled={busy || only} onClick={onSplit} />
        <Button
          variant="danger-ghost"
          size="sm"
          icon="trash"
          iconOnly
          aria-label={`Remove part ${part.name}`}
          title={only ? 'A project keeps at least one part: add another first' : `Remove ${part.name} from the project. Its folder stays on disk.`}
          disabled={busy || only}
          onClick={onRemove}
        />
      </div>
      {editing && (
        <div className="part-blocked">
          <label className="part-add-title" htmlFor={`blocked-${part.id}`}>
            Blocked commands in {part.name}
          </label>
          <textarea
            id={`blocked-${part.id}`}
            className="control mono"
            rows={3}
            placeholder={'git push\nphp artisan migrate'}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <span className="field-hint">One per line. An agent that runs one there stops and asks you, on top of the commands blocked for the whole hub and project.</span>
          <div className="part-add-foot">
            <Button size="sm" variant="secondary" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void saveBlocked()}>
              Save
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}

function AddPart({ project, onAdded }: { project: Project; onAdded: (p: Project) => void }) {
  const machines = useMachines();
  // where the project's parts are: a project on a server gets its next part there too
  const [machineId, setMachineId] = useState(() => projectParts(project).at(-1)?.machineId ?? project.machineId ?? machines[0]?.id ?? 'local');
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [browsing, setBrowsing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const formId = useId();
  const machine = machines.find((m) => m.id === machineId);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const problem = partNameProblem(name);
    if (problem) return setError(problem);
    if (!path.trim()) return setError('Choose a folder.');
    setBusy(true);
    setError('');
    try {
      onAdded(await api.createPart(project.id, { name: name.trim(), machineId, path: path.trim() }));
      toast.success(`${name.trim()} is now a part of ${project.name}.`);
      setName('');
      setPath('');
    } catch (err) {
      setError(partError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <form id={formId} className="form part-add" onSubmit={submit} aria-label="Add a part">
        <h3 className="part-add-title">Add a part</h3>
        <fieldset disabled={busy}>
          <TextField label="Part name" value={name} maxLength={NAME_MAX} placeholder="Backend" onChange={(e) => setName(e.target.value)} />
          <SelectField
            label="Machine"
            value={machineId}
            onChange={(e) => {
              setMachineId(e.target.value);
              setPath('');
            }}
            hint={machine && !machineReady(machine) ? `${machine.name} is ${machineStatus(machine).label.toLowerCase()}.` : undefined}
          >
            {machines.length === 0 && <option value="local">This PC</option>}
            {machines.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
                {machineReady(m) ? '' : ` (${machineStatus(m).label.toLowerCase()})`}
              </option>
            ))}
          </SelectField>
          <Field label="Folder" error={error || undefined}>
            {({ labelId: _l, ...a11y }) => (
              <div className="input-group has-lead has-addon">
                <span className="ig-lead">
                  <Icon name="folder" />
                </span>
                <input
                  className="control mono"
                  placeholder={machine?.probe?.home ? `${machine.probe.home}/projects/app` : '/home/me/projects/app'}
                  value={path}
                  onChange={(e) => {
                    setPath(e.target.value);
                    setError('');
                  }}
                  spellCheck={false}
                  {...a11y}
                />
                <Button className="ig-addon" onClick={() => setBrowsing(true)}>
                  Browse
                </Button>
              </div>
            )}
          </Field>
          <div className="part-add-foot">
            <Button type="submit" variant="secondary" icon="plus" loading={busy}>
              Add part
            </Button>
          </div>
        </fieldset>
      </form>
      {browsing && (
        <FolderBrowser
          machineId={machineId}
          machineName={machine?.name ?? machineId}
          initialPath={path.trim()}
          onClose={() => setBrowsing(false)}
          onChoose={(p) => {
            setPath(p);
            setBrowsing(false);
          }}
        />
      )}
    </>
  );
}

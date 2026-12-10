// Local Changes in the Git tab, as in Fork: Unstaged and Staged files (a click shows the diff, a
// double-click or Space moves the file), the diff of the selected file in hunks, each with Stage
// (or Unstage) and Discard, and lines that can be ticked and moved alone (lineStage.ts: the hub
// takes the index's new text whole). Under the lists, the commit box: Conventional Commits chips,
// Amend (the last message comes back) and Sign-off, Commit and Commit and Push.

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { errorMessage } from '../../api';
import { useEffectiveSettings } from '../../agents/settings';
import { Button } from '../../components/Button';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { Icon } from '../../components/Icon';
import { toast } from '../../components/Toast';
import { copyAndTell, useContextMenu } from '../../lib/contextmenu';
import { fmt, mod } from '../../lib/keys';
import { splitRef } from '../../lib/parts';
import { fsApi, gitApi, type GitOpStatus } from '../../studio/api';
import { readKey } from '../../studio/code/docs';
import { FileIcon } from '../../studio/code/Explorer';
import { showHistory } from '../../studio/code/gitLens';
import { repoKey } from '../../studio/code/partGit';
import type { PartService } from '../../studio/code/partsvc';
import { splitKey } from '../../studio/code/paths';
import type { Workspace } from '../../studio/code/workspace';
import { waitJob } from '../../studio/store';
import type { GitFile, GitTarget } from '../../studio/types';
import { gitError, gitSideChanged, jobSummary, splitPath, STATUS_LABEL, STATUS_LETTER, STATUS_TONE } from '../common';
import { ConventionalChips, ConventionalLint, useConventionalCommits } from '../ConventionalBar';
import { SUGGEST_LABEL, SUGGEST_LABEL_OFFLINE, suggestCommitMessage } from '../suggest';
import { applyLines, hunkHeader, lineDiff, rangeIds, type DiffLine, type Hunk, type LineDiff } from './lineStage';

type Side = 'unstaged' | 'staged';
interface Picked {
  path: string;
  side: Side;
}

const MAX_READ = 10 << 20;
const SUBJECT_MAX = 72;

const unstagedOf = (files: GitFile[]) => files.filter((f) => f.status !== 'conflict' && (f.status === 'untracked' || gitSideChanged(f.worktree)));
const stagedOf = (files: GitFile[]) => files.filter((f) => f.status !== 'conflict' && gitSideChanged(f.index));

// ---- the file lists ----------------------------------------------------------------------

function FileRow({ f, side, partly, on, onPick, onMove }: { f: GitFile; side: Side; partly: boolean; on: boolean; onPick: () => void; onMove: () => void }) {
  const { dir, name } = splitPath(f.path);
  const tone = STATUS_TONE[f.status] ?? 'modified';
  return (
    <div
      role="option"
      aria-selected={on}
      tabIndex={-1}
      data-file={`${side}:${f.path}`}
      className={`gt-file git-${tone} ${on ? 'is-selected' : ''}`}
      title={`${f.path} · ${STATUS_LABEL[f.status] ?? f.status}${partly ? ' · partly staged' : ''}`}
      onClick={onPick}
      onDoubleClick={onMove}
    >
      <input
        type="checkbox"
        className="gt-check"
        aria-label={side === 'staged' ? `Unstage ${f.path}` : `Stage ${f.path}`}
        checked={side === 'staged'}
        ref={(el) => {
          if (el) el.indeterminate = side === 'unstaged' && partly;
        }}
        onClick={(e) => e.stopPropagation()}
        onChange={onMove}
      />
      <span className="gt-status">{STATUS_LETTER[f.status] ?? '•'}</span>
      <FileIcon name={name} />
      <span className="truncate gt-file-name">{name}</span>
      {dir && <span className="truncate text-3 gt-file-dir">{dir}</span>}
    </div>
  );
}

function FileList({
  side,
  files,
  other,
  picked,
  busy,
  onPick,
  onMove,
  onAll,
  onDiscardAll,
}: {
  side: Side;
  files: GitFile[];
  other: GitFile[];
  picked: Picked | null;
  busy: boolean;
  onPick: (p: Picked) => void;
  onMove: (f: GitFile, side: Side) => void;
  onAll: () => void;
  onDiscardAll?: () => void;
}) {
  const onKey = (e: KeyboardEvent) => {
    if (!picked || picked.side !== side) return;
    const i = files.findIndex((f) => f.path === picked.path);
    if (e.key === ' ' && i >= 0) {
      e.preventDefault();
      onMove(files[i], side);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = files[e.key === 'ArrowDown' ? Math.min(files.length - 1, i + 1) : Math.max(0, i - 1)];
      if (n) onPick({ path: n.path, side });
    }
  };
  return (
    <section className="gt-list" aria-label={side === 'staged' ? 'Staged' : 'Unstaged'}>
      <header className="gt-list-head">
        <strong>{side === 'staged' ? 'Staged' : 'Unstaged'}</strong>
        <span className="text-3 tabular">{files.length}</span>
        <span className="spacer" />
        {onDiscardAll && files.length > 0 && <Button size="sm" variant="ghost" iconOnly icon="undo" aria-label="Discard every change" title="Discard every change…" disabled={busy} onClick={onDiscardAll} />}
        {files.length > 0 && (
          <Button size="sm" variant="secondary" disabled={busy} onClick={onAll}>
            {side === 'staged' ? 'Unstage All' : 'Stage All'}
          </Button>
        )}
      </header>
      <div className="gt-list-rows nowheel" role="listbox" aria-label={side === 'staged' ? 'Staged files' : 'Unstaged files'} tabIndex={0} onKeyDown={onKey}>
        {!files.length && <div className="gt-msg">{side === 'staged' ? 'Nothing staged.' : 'No changes.'}</div>}
        {files.map((f) => (
          <FileRow
            key={f.path}
            f={f}
            side={side}
            partly={other.some((o) => o.path === f.path)}
            on={picked?.path === f.path && picked.side === side}
            onPick={() => onPick({ path: f.path, side })}
            onMove={() => onMove(f, side)}
          />
        ))}
      </div>
    </section>
  );
}

// ---- the diff in hunks ---------------------------------------------------------------------

interface Texts {
  diff: LineDiff;
  note: string;
}

/** The two sides of a file's change: index → working tree (unstaged), HEAD → index (staged). */
async function readSides(part: PartService, target: GitTarget, f: GitFile, side: Side): Promise<[string, string]> {
  const index = async () => {
    const r = await gitApi.index(target, f.path);
    if (r.binary) throw new Error('Binary file: stage or discard it whole.');
    return r.exists ? r.text : '';
  };
  if (side === 'staged') {
    const head = await gitApi.show(target, f.oldPath ?? f.path, 'HEAD');
    if (head.binary) throw new Error('Binary file: unstage it whole.');
    return [head.exists ? head.content : '', await index()];
  }
  const work = f.status === 'deleted' ? '' : (await readKey(repoKey(part, f.path), MAX_READ)).content;
  return [await index(), work];
}

function HunkView({
  ws,
  part,
  target,
  file,
  side,
  version,
  onChanged,
}: {
  ws: Workspace;
  part: PartService;
  target: GitTarget;
  file: GitFile;
  side: Side;
  version: number;
  onChanged: () => void;
}) {
  const [texts, setTexts] = useState<Texts | null>(null);
  const [error, setError] = useState('');
  const [chosen, setChosen] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState<{ ids: number[]; label: string } | null>(null);
  const anchor = useRef<number | null>(null);
  const key = repoKey(part, file.path);

  useEffect(() => {
    let stop = false;
    setError('');
    readSides(part, target, file, side)
      .then(([a, b]) => {
        if (stop) return;
        setTexts({ diff: lineDiff(a, b), note: '' });
        setChosen(new Set());
      })
      .catch((err) => {
        if (stop) return;
        setTexts(null);
        setError(errorMessage(err));
      });
    return () => {
      stop = true;
    };
    // the file and the repository's state name what to read
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.path, side, version, target.repo]);

  /** Move the chosen lines: into the index (unstaged side), out of it (staged side). */
  const move = async (ids: Iterable<number>) => {
    if (!texts) return;
    const set = new Set(ids);
    if (!set.size) return;
    setBusy(true);
    try {
      await ws.saveAll();
      const text = side === 'unstaged' ? applyLines(texts.diff, (l) => set.has(l.id)) : applyLines(texts.diff, (l) => !set.has(l.id));
      await gitApi.stage(target, [file.path], text);
      onChanged();
    } catch (err) {
      toast.error(gitError(err));
    } finally {
      setBusy(false);
    }
  };

  /** Take the chosen lines out of the file on disk: the index's lines come back there. */
  const drop = async (ids: number[]) => {
    if (!texts) return;
    const set = new Set(ids);
    await ws.saveAll();
    const { machineId, abs } = splitKey(key);
    await fsApi.write(machineId, { path: abs, content: applyLines(texts.diff, (l) => !set.has(l.id)), projectId: splitRef(part.ref).projectId });
    void ws.reload(key);
    onChanged();
  };

  const pick = (l: DiffLine, e: MouseEvent) => {
    if (l.kind === 'ctx' || !texts) return;
    setChosen((cur) => {
      const n = new Set(cur);
      if (e.shiftKey && anchor.current !== null) for (const id of rangeIds(texts.diff, anchor.current, l.id)) n.add(id);
      else if (n.has(l.id)) n.delete(l.id);
      else n.add(l.id);
      return n;
    });
    anchor.current = l.id;
  };

  const onKey = (e: KeyboardEvent) => {
    if ((e.key === 's' || e.key === 'S') && !mod(e) && chosen.size && !busy) {
      e.preventDefault();
      void move(chosen);
    }
  };

  const hunkIds = (h: Hunk) => h.lines.filter((l) => l.kind !== 'ctx').map((l) => l.id);
  const verb = side === 'unstaged' ? 'Stage' : 'Unstage';
  const partly = side === 'unstaged' && gitSideChanged(file.index);

  return (
    <div className="gt-hunks" tabIndex={0} onKeyDown={onKey} aria-label={`Changes in ${file.path}`}>
      <div className="gt-diff-bar">
        <span className="gt-status">{STATUS_LETTER[file.status] ?? '•'}</span>
        <span className="truncate mono">{file.path}</span>
        {partly && <span className="gt-chip">partly staged</span>}
        <span className="spacer" />
        {chosen.size > 0 && (
          <span className="gt-picked">
            <span className="text-3">
              {chosen.size} {chosen.size === 1 ? 'line' : 'lines'} selected
            </span>
            <Button size="sm" variant="primary" loading={busy} onClick={() => void move(chosen)} title={`${verb} the selected lines (S)`}>
              {verb} {chosen.size} {chosen.size === 1 ? 'line' : 'lines'}
            </Button>
            {side === 'unstaged' && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDiscard({ ids: [...chosen], label: `${chosen.size} ${chosen.size === 1 ? 'line' : 'lines'}` })}>
                Discard lines
              </Button>
            )}
          </span>
        )}
        <Button size="sm" variant="ghost" icon="history" title="The history of this file" onClick={() => void showHistory(ws, key)}>
          History
        </Button>
      </div>
      <div className="gt-hunk-rows nowheel">
        {error && (
          <div className="gt-msg" role="status">
            {error}
          </div>
        )}
        {!texts && !error && <div className="gt-msg">Loading…</div>}
        {texts && !texts.diff.hunks.length && <div className="gt-msg">No line differs{file.status === 'untracked' ? ' (an empty file)' : ''}.</div>}
        {texts?.diff.hunks.map((h) => (
          <div key={h.id} className="gt-hunk">
            <div className="gt-hunk-head">
              <span className="mono truncate">{hunkHeader(h)}</span>
              <span className="spacer" />
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void move(hunkIds(h))}>
                {verb} hunk
              </Button>
              {side === 'unstaged' && (
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDiscard({ ids: hunkIds(h), label: 'this hunk' })}>
                  Discard hunk
                </Button>
              )}
            </div>
            {h.lines.map((l) => (
              <div key={l.id} className={`gt-line is-${l.kind} ${chosen.has(l.id) ? 'is-chosen' : ''}`} onClick={(e) => pick(l, e)}>
                <span className="gt-line-pick">
                  {l.kind !== 'ctx' && <input type="checkbox" className="gt-check" aria-label={`Select line ${l.new ?? l.old}`} checked={chosen.has(l.id)} readOnly tabIndex={-1} />}
                </span>
                <span className="gt-ln tabular">{l.old ?? ''}</span>
                <span className="gt-ln tabular">{l.new ?? ''}</span>
                <span className="gt-sign">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' '}</span>
                <span className="gt-code mono">{l.text || ' '}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
      {discard && (
        <ConfirmDialog title={`Discard ${discard.label}?`} confirmLabel="Discard" danger icon="undo" onClose={() => setDiscard(null)} onConfirm={() => drop(discard.ids)}>
          <p>Those lines of {splitPath(file.path).name} go back to what is staged (or committed). Ctrl+Z in an open editor does not bring them back.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

// ---- the commit box --------------------------------------------------------------------------

function CommitBox({ ws, target, st, staged, onDone }: { ws: Workspace; target: GitTarget; st: GitOpStatus | null; staged: GitFile[]; onDone: () => void }) {
  const conventional = useConventionalCommits();
  const useCli = useEffectiveSettings().git?.commitWithRunner !== false;
  const [message, setMessage] = useState('');
  const [amend, setAmend] = useState(false);
  const [signoff, setSignoff] = useState(false);
  const [busy, setBusy] = useState('');
  const [pushedHead, setPushedHead] = useState(false);
  const [confirmAmend, setConfirmAmend] = useState<null | boolean>(null);
  const draft = useRef('');
  const subject = message.split('\n')[0] ?? '';
  const canCommit = !!message.trim() && (staged.length > 0 || amend) && !busy;

  useEffect(() => {
    setMessage('');
    setAmend(false);
  }, [target.repo]);

  const toggleAmend = async (on: boolean) => {
    setAmend(on);
    if (!on) {
      setMessage(draft.current);
      return;
    }
    draft.current = message;
    try {
      const [d, last] = await Promise.all([gitApi.commitDetail(target, 'HEAD'), gitApi.log(target, 1)]);
      setMessage(d.body ? `${d.subject}\n\n${d.body}` : d.subject);
      setPushedHead(!!last[0]?.pushed);
    } catch (err) {
      toast.error(gitError(err));
      setAmend(false);
    }
  };

  const commit = async (push: boolean, sure = false) => {
    if (amend && pushedHead && !sure) {
      setConfirmAmend(push);
      return;
    }
    setBusy(push ? 'push' : 'commit');
    try {
      await ws.saveAll();
      await gitApi.commit(target, { message: message.trim(), staged: true, ...(amend ? { amend: true } : {}), ...(signoff ? { signoff: true } : {}) });
      setMessage('');
      draft.current = '';
      setAmend(false);
      if (push) {
        const j = await waitJob((await gitApi.push(target, !st?.upstream)).id);
        const { ok, text } = jobSummary(j);
        if (ok) toast.success(text);
        else toast.error(text);
      } else toast.success(amend ? 'Last commit amended.' : 'Committed.');
    } catch (err) {
      toast.error(gitError(err));
    } finally {
      setBusy('');
      onDone();
    }
  };

  const suggest = async () => {
    setBusy('suggest');
    try {
      setMessage(await suggestCommitMessage(target, staged.map((f) => f.path), { staged: true, useCli }));
    } catch (err) {
      toast.error(gitError(err));
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="gt-commit">
      {conventional && <ConventionalChips message={message} onChange={setMessage} disabled={busy === 'suggest'} />}
      <div className="gt-commit-msg">
        <textarea
          className="control prose"
          rows={Math.max(3, Math.min(10, message.split('\n').length))}
          aria-label="Commit message"
          placeholder={busy === 'suggest' ? 'Reading the changes…' : `Commit message (${fmt('Mod+Enter')} commits${st?.branch ? ` on ${st.branch}` : ''})`}
          value={message}
          readOnly={busy === 'suggest'}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && mod(e) && canCommit) {
              e.preventDefault();
              void commit(false);
            }
          }}
        />
        <span className={`gt-count tabular ${subject.length > SUBJECT_MAX ? 'is-over' : ''}`} title="Characters in the first line">
          {subject.length}/{SUBJECT_MAX}
        </span>
      </div>
      {conventional && busy !== 'suggest' && <ConventionalLint message={message} onChange={setMessage} />}
      <div className="gt-commit-opts">
        <label className="check">
          <input type="checkbox" checked={amend} disabled={!!busy || !st?.hasCommits} onChange={(e) => void toggleAmend(e.target.checked)} />
          <span>Amend last commit</span>
        </label>
        <label className="check">
          <input type="checkbox" checked={signoff} disabled={!!busy} onChange={(e) => setSignoff(e.target.checked)} />
          <span>Sign-off</span>
        </label>
      </div>
      {amend && pushedHead && (
        <p className="gt-note">
          <Icon name="alert" /> The last commit is already on a remote: amending it rewrites what others may have.
        </p>
      )}
      <div className="gt-commit-actions">
        <Button size="sm" variant="ghost" icon="sparkle" title={useCli ? SUGGEST_LABEL : SUGGEST_LABEL_OFFLINE} loading={busy === 'suggest'} disabled={!staged.length || !!busy} onClick={() => void suggest()}>
          Suggest
        </Button>
        <span className="spacer" />
        <Button size="sm" variant="primary" icon="check" loading={busy === 'commit'} disabled={!canCommit} onClick={() => void commit(false)} title={`Commit · ${fmt('Mod+Enter')}`}>
          {amend ? 'Amend' : `Commit${staged.length ? ` ${staged.length} ${staged.length === 1 ? 'file' : 'files'}` : ''}`}
        </Button>
        <Button size="sm" icon="arrowUp" loading={busy === 'push'} disabled={!canCommit || !st?.hasRemote} onClick={() => void commit(true)}>
          Commit and Push
        </Button>
      </div>
      {!staged.length && !amend && <p className="gt-hint text-3">Stage changes to commit them.</p>}
      {confirmAmend !== null && (
        <ConfirmDialog
          title="Amend a pushed commit?"
          confirmLabel="Amend"
          danger
          icon="alert"
          onClose={() => setConfirmAmend(null)}
          onConfirm={async () => {
            const push = confirmAmend;
            setConfirmAmend(null);
            await commit(push, true);
          }}
        >
          <p>The last commit is on a remote already. Amending it makes a new commit in its place; pushing it then needs a force push, which this tab does not do.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

// ---- Local Changes ---------------------------------------------------------------------------

export function LocalChanges({ ws, part, target, st, stacked }: { ws: Workspace; part: PartService; target: GitTarget; st: GitOpStatus | null; stacked?: boolean }) {
  const files = useMemo(() => st?.files ?? [], [st]);
  const unstaged = useMemo(() => unstagedOf(files), [files]);
  const staged = useMemo(() => stagedOf(files), [files]);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState<string[] | null>(null);
  const lists = useRef<HTMLDivElement>(null);
  const refresh = useCallback(() => void part.refreshGit(), [part]);

  // the picked file moves with its lines; one that left both lists goes
  const pickedFile = picked && (picked.side === 'staged' ? staged : unstaged).find((f) => f.path === picked.path);
  const other = picked && !pickedFile ? (picked.side === 'staged' ? unstaged : staged).find((f) => f.path === picked.path) : undefined;
  useEffect(() => {
    if (picked && !pickedFile) setPicked(other ? { path: other.path, side: picked.side === 'staged' ? 'unstaged' : 'staged' } : null);
    else if (!picked && (unstaged[0] || staged[0])) setPicked(unstaged[0] ? { path: unstaged[0].path, side: 'unstaged' } : { path: staged[0].path, side: 'staged' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickedFile, other, unstaged, staged]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await ws.saveAll();
      await fn();
    } catch (err) {
      toast.error(gitError(err));
    } finally {
      setBusy(false);
      refresh();
    }
  };
  const move = (f: GitFile, side: Side) => void run(() => (side === 'staged' ? gitApi.unstage(target, [f.path]) : gitApi.stage(target, [f.path])));

  useContextMenu(lists, (req) => {
    const id = req.target.closest<HTMLElement>('[data-file]')?.dataset.file;
    if (!id) return null;
    const side = id.slice(0, id.indexOf(':')) as Side;
    const path = id.slice(id.indexOf(':') + 1);
    const f = files.find((x) => x.path === path);
    if (!f) return null;
    const key = repoKey(part, path);
    return {
      label: path,
      items: [
        { label: side === 'staged' ? 'Unstage' : 'Stage', icon: side === 'staged' ? 'minus' : 'plus', onSelect: () => move(f, side) },
        ...(side === 'unstaged' ? [{ label: 'Discard Changes…', icon: 'undo' as const, danger: true, onSelect: () => setDiscard([path]) }] : []),
        'sep' as const,
        { label: 'Open File', icon: 'file', disabled: f.status === 'deleted', onSelect: () => ws.open(key, { pin: true, source: true }) },
        { label: 'File History', icon: 'history', onSelect: () => void showHistory(ws, key) },
        { label: 'Copy Path', icon: 'copy', onSelect: () => void copyAndTell(path) },
      ],
    };
  });

  return (
    <div className={`gt-changes ${stacked ? 'is-stacked' : ''}`}>
      <div className="gt-changes-left" ref={lists}>
        <FileList
          side="unstaged"
          files={unstaged}
          other={staged}
          picked={picked}
          busy={busy}
          onPick={setPicked}
          onMove={move}
          onAll={() => void run(() => gitApi.stage(target, unstaged.map((f) => f.path)))}
          onDiscardAll={() => setDiscard(unstaged.map((f) => f.path))}
        />
        <FileList side="staged" files={staged} other={unstaged} picked={picked} busy={busy} onPick={setPicked} onMove={move} onAll={() => void run(() => gitApi.unstage(target, staged.map((f) => f.path)))} />
        {!stacked && <CommitBox ws={ws} target={target} st={st} staged={staged} onDone={refresh} />}
      </div>
      {pickedFile && picked ? (
        <HunkView key={`${picked.side}:${picked.path}`} ws={ws} part={part} target={target} file={pickedFile} side={picked.side} version={part.gitVersion} onChanged={refresh} />
      ) : (
        !stacked && <div className="gt-msg gt-changes-empty">{files.length ? 'Pick a file to see its changes.' : 'Nothing to commit: the working tree is clean.'}</div>
      )}
      {stacked && <CommitBox ws={ws} target={target} st={st} staged={staged} onDone={refresh} />}
      {discard && (
        <ConfirmDialog
          title={discard.length === 1 ? `Discard changes in ${splitPath(discard[0]).name}?` : `Discard changes in ${discard.length} files?`}
          confirmLabel="Discard"
          danger
          icon="undo"
          onClose={() => setDiscard(null)}
          onConfirm={async () => {
            await ws.saveAll();
            const r = await gitApi.discard(target, discard);
            toast.success(`A copy of the edits is in ${r.trashedTo}.`);
            for (const p of discard) void ws.reload(repoKey(part, p));
            refresh();
          }}
        >
          <p>{discard.length === 1 ? 'The file goes' : 'The files go'} back to the last commit. A copy of your edits stays in the project’s trash.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

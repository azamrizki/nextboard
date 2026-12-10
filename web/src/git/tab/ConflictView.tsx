// A merge, rebase, cherry-pick or revert that stopped on conflicts, in the Git tab: the files in
// conflict on the left; for the picked one, Ours and Theirs side by side (the index's stages 2 and
// 3, GET …/git/conflict) and the Result under them, which starts as the file with git's markers.
// Each conflict of the Result takes Ours, Theirs or Both, or is edited by hand; Take all ours /
// Take all theirs and Mark as Resolved stage the file (POST …/git/resolve).

import { useEffect, useMemo, useState } from 'react';
import { errorMessage } from '../../api';
import { Button } from '../../components/Button';
import { Icon } from '../../components/Icon';
import { toast } from '../../components/Toast';
import { gitApi, type GitConflict, type GitOpStatus } from '../../studio/api';
import { FileIcon } from '../../studio/code/Explorer';
import { chosenLines, parseConflicts, type Choice } from '../../studio/code/mergeConflicts';
import { repoKey } from '../../studio/code/partGit';
import type { PartService } from '../../studio/code/partsvc';
import type { Workspace } from '../../studio/code/workspace';
import type { GitTarget } from '../../studio/types';
import { gitError, splitPath } from '../common';

function Side({ title, tone, text }: { title: string; tone: 'ours' | 'theirs'; text: string | null }) {
  const lines = text === null ? null : text.split('\n');
  return (
    <section className={`gt-side-pane is-${tone}`} aria-label={title}>
      <header className="gt-pane-head">
        <span className={`gt-chip is-${tone}`}>{title}</span>
        <span className="text-3">{tone === 'ours' ? 'the branch you are on' : 'what comes in'}</span>
      </header>
      <div className="gt-code-pane nowheel">
        {lines === null ? (
          <div className="gt-msg">Deleted on this side.</div>
        ) : (
          lines.map((l, i) => (
            <div key={i} className="gt-cline">
              <span className="gt-ln tabular">{i + 1}</span>
              <span className="gt-code mono">{l || ' '}</span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}

/** The Result with each conflict's choice applied. */
function take(text: string, start: number, choice: Choice): string {
  const lines = text.split('\n');
  const c = parseConflicts(lines).find((x) => x.start === start);
  if (!c) return text;
  return [...lines.slice(0, c.start - 1), ...chosenLines(lines, c, choice), ...lines.slice(c.end)].join('\n');
}

function Resolver({ ws, part, target, path, onResolved }: { ws: Workspace; part: PartService; target: GitTarget; path: string; onResolved: () => void }) {
  const [c, setC] = useState<GitConflict | null>(null);
  const [error, setError] = useState('');
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState('');

  useEffect(() => {
    let stop = false;
    setC(null);
    setError('');
    gitApi
      .conflict(target, path)
      .then((r) => {
        if (stop) return;
        setC(r);
        setResult(r.current ?? r.ours ?? r.theirs ?? '');
      })
      .catch((err) => !stop && setError(gitError(err)));
    return () => {
      stop = true;
    };
    // the repository and the path name the conflict
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.pid, target.repo, path]);

  const left = useMemo(() => parseConflicts(result.split('\n')), [result]);

  const resolve = async (how: 'ours' | 'theirs' | 'text') => {
    setBusy(how);
    try {
      await gitApi.resolve(target, path, how, how === 'text' ? result : undefined);
      void ws.reload(repoKey(part, path));
      toast.success(`${splitPath(path).name} resolved and staged.`);
      onResolved();
    } catch (err) {
      toast.error(gitError(err));
    } finally {
      setBusy('');
    }
  };

  if (error) {
    return (
      <div className="gt-msg" role="alert">
        {error}
      </div>
    );
  }
  if (!c) return <div className="gt-msg">Loading…</div>;
  return (
    <div className="gt-resolver">
      <div className="gt-diff-bar">
        <Icon name="alertCircle" className="gt-conflict-icon" />
        <span className="truncate mono">{path}</span>
        <span className="spacer" />
        <Button size="sm" variant="secondary" loading={busy === 'ours'} disabled={!!busy} onClick={() => void resolve('ours')}>
          Take all ours
        </Button>
        <Button size="sm" variant="secondary" loading={busy === 'theirs'} disabled={!!busy} onClick={() => void resolve('theirs')}>
          Take all theirs
        </Button>
        <Button size="sm" variant="ghost" icon="file" onClick={() => ws.open(repoKey(part, path), { pin: true, source: true })}>
          Open in editor
        </Button>
        <Button size="sm" variant="primary" icon="check" loading={busy === 'text'} disabled={!!busy || c.binary} title={left.length ? 'Conflict markers are still in the result' : undefined} onClick={() => void resolve('text')}>
          Mark as Resolved
        </Button>
      </div>
      {c.binary ? (
        <div className="gt-msg">A binary file: take ours or theirs.</div>
      ) : (
        <>
          <div className="gt-sides">
            <Side title="Ours" tone="ours" text={c.ours} />
            <Side title="Theirs" tone="theirs" text={c.theirs} />
          </div>
          <section className="gt-result" aria-label="Result">
            <header className="gt-pane-head">
              <strong>Result</strong>
              <span className="text-3">editable</span>
              <span className="spacer" />
              <span className={`tabular ${left.length ? 'is-left' : 'text-3'}`}>{left.length ? `${left.length} ${left.length === 1 ? 'conflict' : 'conflicts'} left` : 'No conflict left'}</span>
              <Button size="sm" variant="ghost" iconOnly icon="undo" aria-label="Start again" title="Start again from the file with git’s markers" disabled={result === (c.current ?? '')} onClick={() => setResult(c.current ?? '')} />
            </header>
            {left.length > 0 && (
              <div className="gt-chunks">
                {left.map((x, i) => (
                  <div key={x.start} className="gt-chunk">
                    <span className="is-left">
                      Conflict {i + 1} of {left.length} · line {x.start}
                    </span>
                    <span className="spacer" />
                    <Button size="sm" variant="secondary" className="gt-take-ours" onClick={() => setResult((r) => take(r, x.start, 'current'))}>
                      Ours
                    </Button>
                    <Button size="sm" variant="secondary" className="gt-take-theirs" onClick={() => setResult((r) => take(r, x.start, 'incoming'))}>
                      Theirs
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setResult((r) => take(r, x.start, 'both'))}>
                      Both
                    </Button>
                  </div>
                ))}
              </div>
            )}
            <textarea className="gt-result-text mono nowheel" aria-label="Result" spellCheck={false} value={result} onChange={(e) => setResult(e.target.value)} />
          </section>
        </>
      )}
    </div>
  );
}

export function ConflictView({ ws, part, target, st, stacked }: { ws: Workspace; part: PartService; target: GitTarget; st: GitOpStatus | null; stacked?: boolean }) {
  const conflicts = useMemo(() => (st?.files ?? []).filter((f) => f.status === 'conflict'), [st]);
  const [path, setPath] = useState('');
  const shown = conflicts.find((f) => f.path === path) ?? conflicts[0];

  if (!conflicts.length) {
    return (
      <div className="gt-msg gt-changes-empty">
        <Icon name="check" /> No conflicts left.{st?.operation ? ' Continue when you are ready.' : ''}
      </div>
    );
  }
  return (
    <div className={`gt-conflicts ${stacked ? 'is-stacked' : ''}`}>
      <div className="gt-list" aria-label="Files in conflict">
        <header className="gt-list-head">
          <strong>Conflicts</strong>
          <span className="text-3 tabular">{conflicts.length}</span>
        </header>
        <div className="gt-list-rows nowheel" role="listbox" aria-label="Files in conflict">
          {conflicts.map((f) => {
            const { dir, name } = splitPath(f.path);
            return (
              <div key={f.path} role="option" aria-selected={f === shown} className={`gt-file git-deleted ${f === shown ? 'is-selected' : ''}`} title={f.path} onClick={() => setPath(f.path)}>
                <span className="gt-status">!</span>
                <FileIcon name={name} />
                <span className="truncate gt-file-name">{name}</span>
                {dir && <span className="truncate text-3 gt-file-dir">{dir}</span>}
              </div>
            );
          })}
        </div>
      </div>
      {shown && <Resolver key={shown.path} ws={ws} part={part} target={target} path={shown.path} onResolved={() => void part.refreshGit().catch((err: unknown) => toast.error(errorMessage(err)))} />}
    </div>
  );
}

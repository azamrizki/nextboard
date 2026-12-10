// The lower half of All Commits: the selected commit (Commit | Changes | File Tree) on the left,
// the diff of its selected file on the right, unified or split; History and Blame open the Code
// view's own (gitLens.ts). It also shows a comparison: a commit against the working tree or
// against the current branch, with the files that differ.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { errorMessage } from '../../api';
import { Button } from '../../components/Button';
import { Icon } from '../../components/Icon';
import { toast } from '../../components/Toast';
import { copyAndTell } from '../../lib/contextmenu';
import { formatDateTime, timeAgo } from '../../lib/format';
import { gitApi } from '../../studio/api';
import { RefPills } from '../../studio/code/CommitGraph';
import { FileIcon } from '../../studio/code/Explorer';
import { readKey } from '../../studio/code/docs';
import { showHistory, toggleFileBlame } from '../../studio/code/gitLens';
import { repoKey } from '../../studio/code/partGit';
import type { PartService } from '../../studio/code/partsvc';
import type { Workspace } from '../../studio/code/workspace';
import type { GitCommitDetail, GitCommitFile, GitTarget } from '../../studio/types';
import { splitPath, STATUS_LABEL, STATUS_LETTER, STATUS_TONE } from '../common';
import { Avatar } from './CommitTable';
import { DiffModeToggle, DiffView, type DiffMode } from './DiffView';

/** What the details show: a commit, or a commit compared with the working tree or the current branch. */
export type DetailSubject = { kind: 'commit'; hash: string } | { kind: 'compare'; hash: string; short: string; worktree: boolean };

type Tab = 'commit' | 'changes' | 'tree';

interface Shown {
  detail: GitCommitDetail | null;
  files: GitCommitFile[];
  title: string;
  truncated: boolean;
}

const MAX_READ = 10 << 20;

/** The text of a file at a ref; "" where it is not. */
async function textAt(target: GitTarget, path: string, ref: string): Promise<string> {
  const f = await gitApi.show(target, path, ref);
  if (f.binary) throw new Error('Binary file: nothing to compare.');
  return f.exists ? f.content : '';
}

function Files({ files, selected, tree, onPick }: { files: GitCommitFile[]; selected: string; tree: boolean; onPick: (f: GitCommitFile) => void }) {
  const groups = useMemo(() => {
    if (!tree) return [{ dir: '', files }];
    const by = new Map<string, GitCommitFile[]>();
    for (const f of files) {
      const { dir } = splitPath(f.path);
      by.set(dir, [...(by.get(dir) ?? []), f]);
    }
    return [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([dir, list]) => ({ dir, files: list }));
  }, [files, tree]);
  return (
    <div className="gt-files" role="list" aria-label="Changed files">
      {groups.map((g) => (
        <div key={g.dir || '.'} role="presentation">
          {tree && (
            <div className="gt-tree-dir">
              <Icon name="folder" />
              <span className="truncate">{g.dir || '/'}</span>
            </div>
          )}
          {g.files.map((f) => {
            const { dir, name } = splitPath(f.path);
            return (
              <button
                key={f.path}
                type="button"
                role="listitem"
                className={`gt-file git-${STATUS_TONE[f.status] ?? 'modified'} ${f.path === selected ? 'is-selected' : ''} ${tree ? 'is-indent' : ''}`}
                aria-current={f.path === selected ? 'true' : undefined}
                title={`${f.oldPath ? `${f.oldPath} → ` : ''}${f.path} · ${STATUS_LABEL[f.status] ?? f.status}`}
                onClick={() => onPick(f)}
              >
                <span className="gt-status">{STATUS_LETTER[f.status] ?? '•'}</span>
                <FileIcon name={name} />
                <span className="truncate gt-file-name">{name}</span>
                {!tree && dir && <span className="truncate text-3 gt-file-dir">{dir}</span>}
                <span className="spacer" />
                {f.binary ? (
                  <span className="text-3">bin</span>
                ) : (
                  <span className="tabular gt-counts">
                    {f.add > 0 && <span className="is-add">+{f.add}</span>} {f.del > 0 && <span className="is-del">−{f.del}</span>}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export function CommitDetails({
  ws,
  part,
  target,
  subject,
  mode,
  stacked,
  onMode,
  onSelectHash,
}: {
  ws: Workspace;
  part: PartService;
  target: GitTarget;
  subject: DetailSubject;
  mode: DiffMode;
  /** One column: the diff under the files (a phone, a narrow tab). */
  stacked?: boolean;
  onMode: (m: DiffMode) => void;
  onSelectHash: (hash: string) => void;
}) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<Tab>('commit');
  const [path, setPath] = useState('');
  const version = part.gitVersion;
  const key = `${target.repo}|${subject.kind}|${subject.hash}|${subject.kind === 'compare' ? subject.worktree : ''}`;

  useEffect(() => {
    let stop = false;
    setError('');
    const read = async (): Promise<Shown> => {
      if (subject.kind === 'commit') {
        const d = await gitApi.commitDetail(target, subject.hash);
        return { detail: d, files: d.files ?? [], title: d.subject, truncated: d.truncated };
      }
      if (!subject.worktree) {
        const c = await gitApi.compare(target, 'HEAD', subject.hash);
        return { detail: null, files: c.files ?? [], title: `${subject.short} compared with ${part.git?.branch || 'HEAD'}: ${c.bCount} only there, ${c.aCount} only in ${part.git?.branch || 'HEAD'}`, truncated: c.truncated };
      }
      // the commits since, and what is not committed yet
      const c = await gitApi.compare(target, subject.hash, 'HEAD');
      const files = [...(c.files ?? [])];
      for (const f of part.git?.files ?? []) {
        if (!files.some((x) => x.path === f.path)) files.push({ path: f.path, oldPath: f.oldPath, status: f.status === 'untracked' ? 'added' : f.status, add: f.added, del: f.deleted, binary: f.binary });
      }
      files.sort((a, b) => a.path.localeCompare(b.path));
      return { detail: null, files, title: `${subject.short} compared with the working tree`, truncated: c.truncated };
    };
    read()
      .then((s) => {
        if (stop) return;
        setShown(s);
        setPath((p) => (s.files.some((f) => f.path === p) ? p : (s.files[0]?.path ?? '')));
      })
      .catch((err) => !stop && setError(errorMessage(err)));
    return () => {
      stop = true;
    };
    // the subject is in key; a commit never changes, a comparison follows the repository
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, subject.kind === 'compare' ? version : 0]);

  const file = shown?.files.find((f) => f.path === path) ?? null;
  const load = useCallback(async (): Promise<[string, string]> => {
    if (!file) return ['', ''];
    if (file.binary) throw new Error('Binary file: nothing to compare.');
    const old = file.oldPath ?? file.path;
    if (subject.kind === 'commit') {
      const parents = shown?.detail?.parents.length ?? 0;
      return Promise.all([file.status === 'added' || !parents ? '' : textAt(target, old, `${subject.hash}^`), file.status === 'deleted' ? '' : textAt(target, file.path, subject.hash)]);
    }
    if (!subject.worktree) return Promise.all([textAt(target, old, 'HEAD'), textAt(target, file.path, subject.hash)]);
    const work = readKey(repoKey(part, file.path), MAX_READ)
      .then((r) => r.content)
      .catch(() => '');
    return Promise.all([textAt(target, old, subject.hash), work]);
    // the file and the subject name the diff
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file?.path, file?.status, key, shown?.detail]);

  const blame = async (rel: string) => {
    const k = repoKey(part, rel);
    ws.open(k, { pin: true, source: true });
    // the editor of the file comes with the next renders
    for (let i = 0; i < 40; i++) {
      const ed = ws.activeEditor();
      const model = ws.docs.at(k)?.model;
      if (ed && model && ed.getModel() === model) {
        await toggleFileBlame(ws, ed);
        return;
      }
      await new Promise((r) => window.setTimeout(r, 50));
    }
    toast.info('Open the file, then turn on blame from the command palette.');
  };

  if (error) {
    return (
      <div className="gt-details">
        <div className="gt-msg" role="alert">
          {error}
        </div>
      </div>
    );
  }
  if (!shown) {
    return (
      <div className="gt-details">
        <div className="gt-msg">Loading…</div>
      </div>
    );
  }
  const d = shown.detail;
  const add = shown.files.reduce((n, f) => n + (f.add || 0), 0);
  const del = shown.files.reduce((n, f) => n + (f.del || 0), 0);
  const filesHead = (
    <div className="gt-files-head">
      <span>
        {shown.files.length}
        {shown.truncated ? '+' : ''} {shown.files.length === 1 ? 'file' : 'files'} changed
      </span>
      <span className="spacer" />
      <span className="tabular gt-counts">
        <span className="is-add">+{add}</span> <span className="is-del">−{del}</span>
      </span>
    </div>
  );

  return (
    <div className={`gt-details ${stacked ? 'is-stacked' : ''}`}>
      <div className="gt-info">
        <div className="gt-info-bar">
          {d ? (
            <div className="segmented sm gt-seg" role="radiogroup" aria-label="Details">
              {(
                [
                  ['commit', 'Commit'],
                  ['changes', `Changes ${shown.files.length}`],
                  ['tree', 'File Tree'],
                ] as const
              ).map(([id, label]) => (
                <button key={id} type="button" role="radio" aria-checked={tab === id} className="segmented-item" onClick={() => setTab(id)}>
                  {label}
                </button>
              ))}
            </div>
          ) : (
            <strong className="truncate">{shown.title}</strong>
          )}
          <span className="spacer" />
          {d && <Button size="sm" variant="ghost" iconOnly icon="copy" aria-label="Copy SHA" title="Copy SHA" onClick={() => void copyAndTell(d.hash)} />}
        </div>
        <div className="gt-info-body nowheel">
          {d && tab === 'commit' && (
            <>
              <h3 className="gt-subject">{d.subject}</h3>
              {d.body && <pre className="gt-body">{d.body}</pre>}
              <dl className="gt-meta">
                <dt>Author</dt>
                <dd title={`${d.author} <${d.email}>`}>
                  <Avatar name={d.author} />
                  <span className="truncate">{d.author}</span>
                  <span className="text-3" title={formatDateTime(d.at)}>
                    · {formatDateTime(d.at)}
                  </span>
                </dd>
                {d.committer && (
                  <>
                    <dt>Committer</dt>
                    <dd title={`${d.committer} <${d.committerEmail}>`}>
                      <Avatar name={d.committer} />
                      <span className="truncate">{d.committer}</span>
                      <span className="text-3">· {timeAgo(d.committedAt)}</span>
                    </dd>
                  </>
                )}
                <dt>SHA</dt>
                <dd className="mono gt-sha">{d.hash}</dd>
                {d.parents.length > 0 && (
                  <>
                    <dt>{d.parents.length > 1 ? 'Parents' : 'Parent'}</dt>
                    <dd>
                      {d.parents.map((p) => (
                        <button key={p} type="button" className="gt-link mono" title={`Show ${p}`} onClick={() => onSelectHash(p)}>
                          {p.slice(0, d.short.length)}
                        </button>
                      ))}
                    </dd>
                  </>
                )}
                {d.refs?.length > 0 && (
                  <>
                    <dt>Refs</dt>
                    <dd>
                      <RefPills refs={d.refs} color={0} />
                    </dd>
                  </>
                )}
              </dl>
            </>
          )}
          {(!d || tab !== 'tree') && filesHead}
          {(!d || tab !== 'tree') && <Files files={shown.files} selected={path} tree={false} onPick={(f) => setPath(f.path)} />}
          {d && tab === 'tree' && <Files files={shown.files} selected={path} tree onPick={(f) => setPath(f.path)} />}
          {!shown.files.length && <div className="gt-msg">No files differ.</div>}
        </div>
      </div>
      {file && (
        <DiffView
          path={file.path}
          load={load}
          mode={mode}
          fontSize={ws.editorPrefs.fontSize}
          bar={
            <div className="gt-diff-bar">
              <FileIcon name={splitPath(file.path).name} />
              <span className="truncate mono" title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
                {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
              </span>
              <span className="spacer" />
              <DiffModeToggle mode={mode} onChange={onMode} />
              <Button size="sm" variant="ghost" icon="history" title="The history of this file" onClick={() => void showHistory(ws, repoKey(part, file.path))}>
                History
              </Button>
              {file.status !== 'deleted' && (
                <Button size="sm" variant="ghost" icon="user" title="Who changed each line, in the editor" onClick={() => void blame(file.path)}>
                  Blame
                </Button>
              )}
            </div>
          }
        />
      )}
    </div>
  );
}

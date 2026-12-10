// Git tile (node kind "git", docs/API-studio.md §3.4): the board's summary of a repository, which
// opens into the Git tab of the Code view (git/tab/open.ts). The branch with ahead/behind and the
// last fetch, Fetch / Pull / Push / Commit, the changed files with ticks and a quick commit box
// (Conventional Commits helpers when that skill is on), the last commits on their lanes; a merge,
// rebase or cherry-pick that stopped shows its conflicts with Resolve in Code, Continue and Abort.
// It replaces the Branches card: an old "branches" node is a git node (the hub renames it). In a
// project of several parts the tile is about one part (data.partId), picked first; a part with
// several repositories picks one in the header, and a small tile shows one row per repository.
// It follows the gitPart events of the studio store, as the Git panel does.

import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as RMouseEvent, type ReactNode } from 'react';
import type { NodeProps } from '@xyflow/react';
import { isCode } from '../api';
import { useEffectiveSettings } from '../agents/settings';
import { Button } from '../components/Button';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Icon } from '../components/Icon';
import { ContextMenu, Menu, type MenuEntry, type MenuItem } from '../components/Menu';
import { toast } from '../components/Toast';
import type { FlowNode } from '../board/flow';
import { TileFrame, TileHead, stopKeys } from '../board/tiles/common';
import { useBoardEnv } from '../board/ui';
import { copyText } from '../lib/clipboard';
import { editableOf } from '../lib/contextmenu';
import { formatDateTime, timeAgo } from '../lib/format';
import { mod } from '../lib/keys';
import { useLayout } from '../lib/layout';
import { partRef, projectParts } from '../lib/parts';
import type { Project, ProjectPart } from '../lib/types';
import { orchStore } from '../orch/store';
import type { Job } from '../orch/types';
import { useMachines } from '../store';
import { gitApi } from '../studio/api';
import { refPills, type GraphRow } from '../studio/code/commitGraph';
import { jobActive, studioStore, useJob, useStudio } from '../studio/store';
import type { GitCommit, GitFile, GitRef, GitStatus, GitTarget } from '../studio/types';
import { gitError, jobSummary, splitPath, STATUS_LABEL, STATUS_LETTER } from './common';
import { ConventionalChips, ConventionalLint, useConventionalCommits } from './ConventionalBar';
import { sumRepos } from './parts';
import { RepoRows, RepoStat } from './RepoRows';
import { SUGGEST_LABEL, SUGGEST_LABEL_OFFLINE, suggestCommitMessage } from './suggest';
import { openGitTab } from './tab/open';
import { miniGraph, operationOf, operationWord, shortAgo, splitConflicts, tabViewOf, TILE_COMMITS } from './tile';
import '../styles/git-tile.css';

/** Changed files listed on the tile; the rest are in the Git tab. */
const MAX_FILES = 5;
/** Below this height the tile shows only its summary. */
const COMPACT_H = 300;

function GitTileImpl({ id, data, selected }: NodeProps<FlowNode>) {
  const { project, ctl } = useBoardEnv();
  const parts = projectParts(project);
  const want = typeof data.node.data.partId === 'string' ? data.node.data.partId : '';
  // several parts: the tile's part, none until picked
  const part = parts.length > 1 ? parts.find((p) => p.id === want) : parts[0];
  const pid = part ? partRef(project, part) : '';
  // ticks, draft and job belong to one repository
  const repo = useStudio((s) => (pid ? (s.gitRepo[pid] ?? '') : ''));
  const pickPart = (partId: string) => ctl.apply([{ op: 'patch', id, set: { data: { partId } } }]);
  return (
    <TileFrame id={id} kind="git" selected={!!selected} label="Git" minW={280} minH={150}>
      {part ? (
        <RepoTile key={`${part.id}|${repo}`} id={id} project={project} part={part} multi={parts.length > 1} compact={data.node.h < COMPACT_H} onPickPart={pickPart} />
      ) : (
        <>
          <TileHead id={id} icon="branch" title="Git" meta={<span className="tile-meta truncate">{project.name}</span>} menuLabel="Git tile actions" />
          <div className="gt-body nodrag nowheel">
            <p className="tile-hint">Pick the part of {project.name} this tile shows.</p>
            <ul className="plain git-part-rows" aria-label="Parts">
              {parts.map((p) => (
                <PartRow key={p.id} project={project} part={p} onPick={() => pickPart(p.id)} />
              ))}
            </ul>
          </div>
        </>
      )}
    </TileFrame>
  );
}

export const GitTile = memo(GitTileImpl);

/** A part of the project as a row to pick: its repositories' state. */
function PartRow({ project, part, onPick }: { project: Project; part: ProjectPart; onPick: () => void }) {
  const pref = partRef(project, part);
  const items = useStudio((s) => s.gitRepos[pref]?.items);
  useEffect(() => {
    void studioStore.loadGitRepos(pref);
  }, [pref]);
  const sum = sumRepos(items);
  return (
    <li>
      <button type="button" className="git-part-repo git-part-row nodrag" title={part.path} onClick={onPick}>
        <Icon name="chevronRight" className="git-part-repo-icon" />
        <span className="git-part-repo-name truncate">{part.name}</span>
        {!items ? (
          <span className="spinner" role="status" aria-label="Reading" />
        ) : items.length === 0 ? (
          <span className="git-part-stat text-3">No Git repository</span>
        ) : items.length === 1 ? (
          <RepoStat s={items[0]} error={items[0].error} />
        ) : (
          <span className="git-part-stat tabular">
            <span>{items.length} repositories</span>
            <span className={sum.changed ? 'git-part-changed' : 'text-3'}>{sum.changed} changed</span>
          </span>
        )}
      </button>
    </li>
  );
}

/** The status and the last commits of the repository the tile shows, read again on every gitPart event. */
function useRepoState(target: GitTarget, ready: boolean) {
  const rev = useStudio((s) => s.gitRev[target.pid] ?? 0);
  const [st, setSt] = useState<GitStatus | null>(null);
  const [commits, setCommits] = useState<GitCommit[] | null>(null);
  const [error, setError] = useState('');
  const turn = useRef(0);

  const apply = useCallback(
    (next: GitStatus) => {
      setSt(next);
      setError('');
      if (next.isRepo && studioStore.gitTarget(target.pid).repo === target.repo)
        studioStore.setGitSummary(target.pid, { branch: next.branch, ahead: next.ahead, behind: next.behind, changed: next.changed ?? next.files?.length ?? 0 });
    },
    [target],
  );

  const load = useCallback(async () => {
    if (!ready) return;
    const me = ++turn.current;
    try {
      const s = await gitApi.status(target);
      const log = s.isRepo && s.hasCommits !== false ? await gitApi.graph(target, { all: true, skip: 0, limit: TILE_COMMITS }).catch(() => null) : [];
      if (me !== turn.current) return;
      apply(s);
      if (log) setCommits(log);
    } catch (err) {
      if (me === turn.current) setError(gitError(err));
    }
  }, [target, ready, apply]);

  // first load at once, then after each change the hub reports (a burst reads once)
  const first = useRef(true);
  useEffect(() => {
    if (!ready) return;
    if (first.current) {
      first.current = false;
      void load();
      return;
    }
    const t = window.setTimeout(() => void load(), 300);
    return () => window.clearTimeout(t);
  }, [rev, load, ready]);

  return { st, commits, error, load, apply };
}

interface RepoTileProps {
  id: string;
  project: Project;
  part: ProjectPart;
  /** The project has several parts: the header picks the part. */
  multi: boolean;
  compact: boolean;
  onPickPart: (partId: string) => void;
}

function RepoTile({ id, project, part, multi, compact, onPickPart }: RepoTileProps) {
  const { cardMenu } = useBoardEnv();
  const pid = partRef(project, part);
  const repos = useStudio((s) => s.gitRepos[pid]?.items);
  const repo = useStudio((s) => s.gitRepo[pid] ?? '');
  const target = useMemo<GitTarget>(() => ({ pid, repo }), [pid, repo]);
  useEffect(() => {
    void studioStore.loadGitRepos(pid);
  }, [pid]);
  const { st, commits, error, load, apply } = useRepoState(target, !!repos);
  const machines = useMachines();
  const machine = machines.find((m) => m.id === (part.machineId || 'local'))?.name ?? '';
  const touch = useLayout().input === 'touch';
  const label = multi ? part.name : '';

  // push / pull / fetch run as jobs: tell how they ended, then read again
  const [jobId, setJobId] = useState<string | null>(null);
  const job = useJob(jobId);
  const running = jobActive(job);
  const reported = useRef<string | null>(null);
  useEffect(() => {
    if (!job || jobActive(job) || reported.current === job.id) return;
    reported.current = job.id;
    const s = jobSummary(job);
    const text = `${label ? `${label}: ` : ''}${s.text}`;
    if (s.ok) toast.success(text);
    else toast.error(text);
    void load();
  }, [job, load, label]);
  const startJob = (what: string, fn: () => Promise<Job>) =>
    void fn()
      .then((j) => {
        orchStore.upsertJob(j);
        reported.current = null;
        setJobId(j.id);
      })
      .catch((err) => toast.error(`${what} failed: ${gitError(err)}`));

  // the quick commit: ticked files, a message
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState('');
  const [committing, setCommitting] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const conventional = useConventionalCommits();
  const settings = useEffectiveSettings();
  const useCli = settings.git?.commitWithRunner !== false;
  const msgRef = useRef<HTMLInputElement>(null);
  const files = useMemo(() => st?.files ?? [], [st]);
  const checked = useMemo(() => files.filter((f) => !excluded.has(f.path)).map((f) => f.path), [files, excluded]);

  const op = operationOf(st);
  const inOp = !!st?.isRepo && !!op;
  const hasRepo = !!st?.isRepo;
  const canFetch = hasRepo && st.hasRemote;
  const canPull = canFetch && !!st.upstream && !st.detached;
  const canPush = hasRepo && st.hasRemote && !st.detached && !!st.hasCommits && (st.ahead > 0 || !st.upstream);
  const canCommit = hasRepo && files.length > 0 && !inOp;
  const [abortAsk, setAbortAsk] = useState(false);
  const [busyOp, setBusyOp] = useState(false);

  const open = () => openGitTab(pid, { view: tabViewOf(st), repo });
  const refresh = () => void studioStore.loadGitRepos(pid, true).then(load);
  const doFetch = () => startJob('Fetch', () => gitApi.fetch(target));
  const pull = () => startJob('Pull', () => gitApi.pull(target));
  const push = () => startJob(st?.upstream ? 'Push' : 'Publish', () => gitApi.push(target, !st?.upstream));
  const focusCommit = () => {
    if (msgRef.current) msgRef.current.focus();
    else openGitTab(pid, { view: 'changes', repo });
  };

  const commit = async () => {
    const msg = message.trim();
    if (!msg || !checked.length || committing) return;
    setCommitting(true);
    try {
      const r = await gitApi.commit(target, { message: msg, paths: checked });
      apply(r.status);
      setMessage('');
      setExcluded(new Set());
      toast.success(`Committed ${r.commit.short} “${r.commit.subject}”${label ? ` in ${label}` : ''}.`);
      void load();
    } catch (err) {
      toast.error(isCode(err, 'large_files') ? `${gitError(err)} Open the Git tab to do that.` : `Commit failed: ${gitError(err)}`);
    } finally {
      setCommitting(false);
    }
  };

  const suggest = async () => {
    setSuggesting(true);
    try {
      setMessage(await suggestCommitMessage(target, checked, { useCli }));
    } catch (err) {
      toast.error(`No suggestion: ${gitError(err)}`);
    } finally {
      setSuggesting(false);
    }
  };

  const operate = async (action: 'continue' | 'abort') => {
    setBusyOp(true);
    try {
      apply(await gitApi.operation(target, action));
      void load();
    } finally {
      setBusyOp(false);
    }
  };

  const gitItems: MenuItem[] = [
    { label: 'Open in Code', icon: 'code', onSelect: open },
    { label: 'Fetch', icon: 'download', disabled: !canFetch || running, onSelect: doFetch },
    { label: st?.behind ? `Pull ${st.behind}` : 'Pull', icon: 'arrowDown', disabled: !canPull || running, onSelect: pull },
    { label: st?.upstream || !hasRepo ? 'Push' : 'Publish branch', icon: 'upload', disabled: !canPush || running, onSelect: push },
    { label: 'Commit…', icon: 'check', disabled: !canCommit, onSelect: focusCommit },
    { label: 'Copy branch name', icon: 'copy', disabled: !st?.branch || st.detached, onSelect: () => void copyText(st?.branch ?? '').then((ok) => ok && toast.success('Branch name copied.')) },
    { label: 'Refresh', icon: 'refresh', onSelect: refresh },
  ];
  const menu: MenuEntry[] = [gitItems[0], 'sep', ...gitItems.slice(1, 5), 'sep', ...gitItems.slice(5)];

  // right-click on the tile: its Git actions, then what every card has; a text field keeps its own menu
  const [ctx, setCtx] = useState<{ x: number; y: number } | null>(null);
  const onContextMenu = (e: RMouseEvent) => {
    if (editableOf(e.target as Element)) return;
    e.preventDefault();
    e.stopPropagation();
    setCtx({ x: e.clientX, y: e.clientY });
  };

  const repoName = (path: string) => path || repos?.find((r) => r.path === path)?.name || part.name;
  const meta = (
    <span className="gt-meta">
      {multi && (
        <Menu
          label={`Part: ${part.name}`}
          className="nodrag"
          triggerClassName="gt-pick"
          trigger={
            <>
              <span className="truncate">{part.name}</span>
              <Icon name="chevronDown" />
            </>
          }
          items={projectParts(project).map((p) => ({ label: p.name, checked: p.id === part.id, onSelect: () => onPickPart(p.id) }))}
        />
      )}
      {!!repos && repos.length > 1 && (
        <Menu
          label={`Repository: ${repoName(repo)}`}
          className="nodrag"
          triggerClassName="gt-pick"
          trigger={
            <>
              <span className="truncate mono">{repoName(repo)}</span>
              <Icon name="chevronDown" />
            </>
          }
          items={repos.map((r) => ({ label: r.path || `${r.name} (part folder)`, checked: r.path === repo, onSelect: () => studioStore.selectGitRepo(pid, r.path) }))}
        />
      )}
      <span className="tile-meta truncate">{multi ? `part of ${project.name}` : project.name}{machine ? ` · ${machine}` : ''}</span>
    </span>
  );

  const fetched = st?.hasRemote ? (st.fetchedAt ? `fetched ${timeAgo(st.fetchedAt)}` : 'never fetched') : hasRepo ? 'local only' : '';
  const purpose = running ? job?.purpose : '';
  const clean = hasRepo && !inOp && files.length === 0;

  return (
    <>
      <TileHead
        id={id}
        icon="branch"
        title="Git"
        meta={meta}
        actions={
          <>
            <Button size="sm" variant="ghost" iconOnly icon="refresh" className="nodrag" aria-label="Refresh" title="Refresh" onClick={refresh} />
            <Button size="sm" variant="ghost" iconOnly icon="code" className="nodrag" aria-label="Open in Code" title="Open in Code: the Git tab of the Code view" onClick={open} />
          </>
        }
        menu={menu}
        menuLabel="Git tile actions"
      />
      <div className={`gt-body nodrag nowheel ${touch ? 'is-touch' : ''} ${compact ? 'is-compact' : ''}`} onContextMenu={onContextMenu}>
        {error && <p className="field-error">{error}</p>}
        {!st && !error && (
          <p className="tile-hint" role="status">
            <span className="spinner" aria-hidden="true" /> Reading the repository…
          </p>
        )}
        {st && !st.isRepo && (
          <div className="gt-empty">
            <p className="tile-hint">{repos?.length ? `${repoName(repo)} is no longer a Git repository.` : `${multi ? part.name : project.name} isn’t a Git repository yet.`}</p>
            <Button size="sm" icon="code" onClick={open}>
              Open in Code
            </Button>
          </div>
        )}

        {hasRepo && (
          <>
            <div className="gt-branch">
              <span className={`gt-branch-name truncate ${st.detached ? 'is-detached' : ''}`} title={st.detached ? 'Detached HEAD' : `Branch ${st.branch}`}>
                <Icon name="branch" />
                <span className="truncate">{st.detached ? `detached at ${st.branch || 'HEAD'}` : st.branch || 'main'}</span>
              </span>
              {st.upstream && (
                <span className="gt-ab tabular" title={`vs ${st.upstream}`}>
                  <span className={st.ahead ? 'is-ahead' : 'text-3'}>↑{st.ahead}</span>
                  <span className={st.behind ? 'is-behind' : 'text-3'}>↓{st.behind}</span>
                </span>
              )}
              <span className="spacer" />
              {compact && clean ? (
                <span className="gt-tag is-clean">clean</span>
              ) : compact && !inOp ? (
                <span className="gt-tag tabular">{st.changed ?? files.length} changed</span>
              ) : (
                <span className="gt-fetched fs-xs text-3" title={st.fetchedAt ? formatDateTime(st.fetchedAt) : undefined}>
                  {fetched}
                </span>
              )}
            </div>

            {!compact && !inOp && (
              <div className="gt-acts">
                <Button size="sm" icon="download" loading={purpose === 'fetch'} disabled={!canFetch || running} onClick={doFetch}>
                  Fetch
                </Button>
                <Button size="sm" icon="arrowDown" loading={purpose === 'pull'} disabled={!canPull || running} onClick={pull}>
                  Pull
                  {!!st.behind && <span className="gt-n tabular">{st.behind}</span>}
                </Button>
                <Button size="sm" icon="upload" loading={purpose === 'push'} disabled={!canPush || running} onClick={push}>
                  {st.upstream ? 'Push' : 'Publish'}
                  {!!st.ahead && <span className="gt-n tabular">{st.ahead}</span>}
                </Button>
                <Button size="sm" icon="check" disabled={!canCommit} onClick={focusCommit}>
                  Commit
                </Button>
              </div>
            )}

            {inOp && (
              <OperationBanner
                op={op}
                st={st}
                busy={busyOp}
                compact={compact}
                onResolve={() => openGitTab(pid, { view: 'conflicts', repo })}
                onContinue={() => void operate('continue').catch((err) => toast.error(`Continue failed: ${gitError(err)}`))}
                onAbort={() => setAbortAsk(true)}
              />
            )}

            {!compact && inOp && <ConflictFiles files={files} />}

            {!compact && !inOp && (
              <section className="gt-sec" aria-label="Changes">
                <div className="gt-sec-h">
                  {files.length > 0 && (
                    <input
                      type="checkbox"
                      className="gt-all"
                      aria-label="Include every changed file"
                      title="Include every changed file"
                      checked={checked.length === files.length}
                      ref={(el) => {
                        if (el) el.indeterminate = checked.length > 0 && checked.length < files.length;
                      }}
                      onChange={() => setExcluded(checked.length === files.length ? new Set(files.map((f) => f.path)) : new Set())}
                    />
                  )}
                  <span>
                    Changes <span className="tabular">{st.changed ?? files.length}</span>
                  </span>
                  <span className="spacer" />
                  {files.length > 0 && <span className="tabular">{checked.length === files.length ? 'all ticked' : `${checked.length} ticked`}</span>}
                </div>
                {files.length === 0 ? (
                  <p className="gt-none">Nothing to commit — the working tree is clean.</p>
                ) : (
                  <ul className="plain gt-files" aria-label="Changed files">
                    {files.slice(0, MAX_FILES).map((f) => (
                      <FileRow
                        key={f.path}
                        f={f}
                        checked={!excluded.has(f.path)}
                        onToggle={() =>
                          setExcluded((cur) => {
                            const n = new Set(cur);
                            if (n.has(f.path)) n.delete(f.path);
                            else n.add(f.path);
                            return n;
                          })
                        }
                      />
                    ))}
                  </ul>
                )}
                {(st.changed ?? files.length) > MAX_FILES && (
                  <button type="button" className="gt-more" onClick={() => openGitTab(pid, { view: 'changes', repo })}>
                    + {(st.changed ?? files.length) - MAX_FILES} more · <span>Open in Code</span>
                  </button>
                )}
              </section>
            )}

            {!compact && canCommit && (
              <div className="gt-commit">
                {conventional && <ConventionalChips message={message} onChange={setMessage} disabled={suggesting || committing} />}
                <div className="gt-commit-row">
                  <input
                    ref={msgRef}
                    className="control control-sm grow"
                    value={message}
                    readOnly={suggesting}
                    placeholder={suggesting ? 'Reading the changes…' : 'Commit message'}
                    aria-label="Commit message"
                    onChange={(e) => setMessage(e.target.value)}
                    onKeyDown={(e) => {
                      stopKeys(e);
                      if (e.key === 'Enter' && (mod(e) || !e.shiftKey)) {
                        e.preventDefault();
                        void commit();
                      }
                    }}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon="sparkle"
                    loading={suggesting}
                    disabled={!checked.length || committing}
                    aria-label={SUGGEST_LABEL}
                    title={useCli ? SUGGEST_LABEL : SUGGEST_LABEL_OFFLINE}
                    onClick={() => void suggest()}
                  />
                  <Button size="sm" variant="primary" loading={committing} disabled={!checked.length || !message.trim() || suggesting} onClick={() => void commit()}>
                    Commit {checked.length}
                  </Button>
                </div>
                {conventional && !suggesting && <ConventionalLint message={message} onChange={setMessage} />}
              </div>
            )}

            {compact && !!repos && repos.length > 1 ? (
              <RepoRows pid={pid} label={`Repositories of ${multi ? part.name : project.name}`} className="gt-repos" disabled={running || committing} />
            ) : (
              !!commits?.length && (
                <section className="gt-sec" aria-label="Recent commits">
                  {!compact && (
                    <div className="gt-sec-h">
                      <span>Recent commits</span>
                      <span className="spacer" />
                      <span>All branches</span>
                    </div>
                  )}
                  <MiniGraph commits={commits} count={compact ? 3 : TILE_COMMITS} />
                </section>
              )
            )}
          </>
        )}
      </div>
      {!compact && hasRepo && (
        <div className="tile-foot gt-foot nodrag">
          {running && job && (
            <span className="gt-job fs-xs text-3 truncate" role="status">
              {job.progress?.text || `${job.purpose ?? 'Git'}…`}
            </span>
          )}
          <span className="spacer" />
          <Button size="sm" icon="code" onClick={open}>
            Open in Code
          </Button>
        </div>
      )}
      {ctx && <ContextMenu x={ctx.x} y={ctx.y} label="Git tile actions" items={[...menu, 'sep', ...cardMenu(id, true)]} onClose={() => setCtx(null)} />}
      {abortAsk && (
        <ConfirmDialog
          title={`Abort the ${op || 'operation'}?`}
          confirmLabel={`Abort ${op || 'operation'}`}
          danger
          onClose={() => setAbortAsk(false)}
          onConfirm={async () => {
            try {
              await operate('abort');
            } catch (err) {
              throw new Error(gitError(err));
            }
          }}
        >
          <p>Git puts the branch back as it was before the {op || 'operation'}. What you resolved so far is lost.</p>
        </ConfirmDialog>
      )}
    </>
  );
}

function FileRow({ f, checked, onToggle }: { f: GitFile; checked: boolean; onToggle: () => void }) {
  const { dir, name } = splitPath(f.path);
  return (
    <li className="gt-file">
      <label className="gt-file-row" title={f.path}>
        <input type="checkbox" checked={checked} onChange={onToggle} aria-label={`Include ${f.path}`} />
        <FileName f={f} dir={dir} name={name} />
        <Counts f={f} />
      </label>
    </li>
  );
}

function FileName({ f, dir, name }: { f: GitFile; dir: string; name: string }) {
  return (
    <>
      <span className={`git-status st-${f.status}`} title={STATUS_LABEL[f.status] ?? f.status} aria-label={STATUS_LABEL[f.status] ?? f.status}>
        {STATUS_LETTER[f.status] ?? '?'}
      </span>
      <span className="gt-file-name truncate">{name}</span>
      {dir && <span className="gt-file-dir truncate">{dir.replace(/\/$/, '')}</span>}
    </>
  );
}

function Counts({ f }: { f: GitFile }) {
  if (f.binary) return <span className="gt-count text-3">binary</span>;
  if (!f.added && !f.deleted) return null;
  return (
    <span className="gt-count tabular">
      {!!f.added && <span className="is-add">+{f.added}</span>}
      {!!f.deleted && <span className="is-del">−{f.deleted}</span>}
    </span>
  );
}

/** A merge, rebase, cherry-pick or revert that stopped: what it is, Resolve in Code, Continue, Abort. */
function OperationBanner({
  op,
  st,
  busy,
  compact,
  onResolve,
  onContinue,
  onAbort,
}: {
  op: string;
  st: GitStatus;
  busy: boolean;
  compact: boolean;
  onResolve: () => void;
  onContinue: () => void;
  onAbort: () => void;
}) {
  const n = st.conflicts;
  const what: ReactNode = (
    <>
      <strong>{operationWord(op)}</strong>
      {!st.detached && st.branch && (
        <>
          {' '}
          into <span className="mono">{st.branch}</span>
        </>
      )}
    </>
  );
  return (
    <div className="gt-op" role="status">
      <div className="gt-op-head">
        <Icon name="alert" />
        <span className="truncate">{what}</span>
      </div>
      {!compact && (
        <p className="gt-op-text">{n > 0 ? `${n === 1 ? '1 file has a conflict' : `${n} files have conflicts`}. Resolve ${n === 1 ? 'it' : 'them'}, then Continue.` : 'No conflicts left. Continue to finish.'}</p>
      )}
      <div className="gt-op-acts">
        <Button size="sm" variant="primary" icon="code" onClick={onResolve}>
          {n > 0 ? 'Resolve in Code' : 'Open in Code'}
        </Button>
        <Button size="sm" disabled={n > 0 || busy} loading={busy} title={n > 0 ? 'Resolve every conflict first' : undefined} onClick={onContinue}>
          Continue
        </Button>
        <span className="spacer" />
        <Button size="sm" variant="danger-ghost" disabled={busy} onClick={onAbort}>
          Abort
        </Button>
      </div>
    </div>
  );
}

/** During a merge: the files with a conflict, then those merged cleanly. */
function ConflictFiles({ files }: { files: GitFile[] }) {
  const { conflicts, clean } = splitConflicts(files);
  const list = (items: GitFile[], max: number) => (
    <ul className="plain gt-files">
      {items.slice(0, max).map((f) => {
        const { dir, name } = splitPath(f.path);
        return (
          <li key={f.path} className="gt-file">
            <span className="gt-file-row" title={f.path}>
              <FileName f={f} dir={dir} name={name} />
              <Counts f={f} />
            </span>
          </li>
        );
      })}
      {items.length > max && <li className="gt-none">+ {items.length - max} more</li>}
    </ul>
  );
  return (
    <>
      {conflicts.length > 0 && (
        <section className="gt-sec" aria-label="Conflicts">
          <div className="gt-sec-h">
            <span>
              Conflicts <span className="tabular">{conflicts.length}</span>
            </span>
          </div>
          {list(conflicts, MAX_FILES)}
        </section>
      )}
      {clean.length > 0 && (
        <section className="gt-sec" aria-label="Merged cleanly">
          <div className="gt-sec-h">
            <span>
              Merged cleanly <span className="tabular">{clean.length}</span>
            </span>
          </div>
          {list(clean, 3)}
        </section>
      )}
    </>
  );
}

// ---- the mini graph of the last commits ----

const ROW_H = 24;
const LEFT = 8;
const STEP = 10;
const laneVar = (color: number) => `var(--wb-lane-${color})`;

function MiniGraph({ commits, count }: { commits: GitCommit[]; count: number }) {
  const g = useMemo(() => miniGraph(commits, count), [commits, count]);
  const width = LEFT * 2 + (g.lanes - 1) * STEP;
  return (
    <ul className="plain gt-graph" aria-label="Last commits">
      {g.commits.map((c, i) => {
        const head = (c.refs ?? []).some((r) => r.kind === 'head');
        return (
          <li key={c.hash} className="gt-commit-line" title={`${c.short} · ${c.author} · ${formatDateTime(c.at)}\n${c.subject}`}>
            <GraphCell row={g.rows[i]} width={width} pushed={c.pushed} head={head} merge={(c.parents?.length ?? 0) > 1} />
            <Pills refs={c.refs} color={g.rows[i].color} />
            <span className="gt-commit-subject truncate">{c.subject}</span>
            <span className="gt-commit-time tabular">{shortAgo(c.at)}</span>
          </li>
        );
      })}
    </ul>
  );
}

function GraphCell({ row, width, pushed, head, merge }: { row: GraphRow; width: number; pushed: boolean; head: boolean; merge: boolean }) {
  const x = (lane: number) => LEFT + lane * STEP;
  const at = x(row.lane);
  const mid = ROW_H / 2;
  const line = (x1: number, y1: number, x2: number, y2: number) => {
    if (x1 === x2) return `M${x1} ${y1}V${y2}`;
    const m = (y1 + y2) / 2;
    return `M${x1} ${y1}C${x1} ${m} ${x2} ${m} ${x2} ${y2}`;
  };
  return (
    <svg className="gt-graph-cell" width={width} height={ROW_H} aria-hidden="true">
      {row.through.map((l) => (
        <path key={`t${l.lane}`} d={line(x(l.lane), 0, x(l.lane), ROW_H)} stroke={laneVar(l.color)} />
      ))}
      {row.above.map((l) => (
        <path key={`a${l.lane}`} d={line(x(l.lane), 0, at, mid)} stroke={laneVar(l.color)} />
      ))}
      {row.below.map((l) => (
        <path key={`b${l.lane}`} d={line(at, mid, x(l.lane), ROW_H)} stroke={laneVar(l.color)} />
      ))}
      {head && <circle className="gt-graph-head" cx={at} cy={mid} r={6.5} stroke={laneVar(row.color)} />}
      {/* hollow: not on any remote yet */}
      <circle cx={at} cy={mid} r={merge ? 2.5 : 3.5} fill={pushed ? laneVar(row.color) : 'var(--surface-solid)'} stroke={laneVar(row.color)} />
    </svg>
  );
}

/** The first branch or tag on a commit, and how many more. */
function Pills({ refs, color }: { refs?: GitRef[]; color: number }) {
  const pills = refPills(refs);
  if (!pills.length) return null;
  const p = pills[0];
  return (
    <span className="gt-refs" style={{ '--lane': laneVar(color) } as CSSProperties} title={pills.map((x) => x.name).join(', ')}>
      <span className={`gt-ref is-${p.kind}`}>
        <Icon name={p.kind === 'tag' ? 'tag' : p.kind === 'remote' ? 'cloud' : p.kind === 'head' ? 'check' : 'branch'} />
        <span className="truncate">{p.name}</span>
      </span>
      {pills.length > 1 && <span className="gt-ref is-more">+{pills.length - 1}</span>}
    </span>
  );
}

// The Git tab of the Code view: a Git client laid out like Fork (fork.dev), in place of the old
// Commit graph tab. A toolbar (repository, branch, Fetch, Pull, Push, Stash, Branch, Merge,
// Rebase, search), the refs on the left (RefSidebar), and Local Changes, All Commits with the
// selected commit's details under them, or the files in conflict. On a narrow tab the left side
// is a drawer and the details sit under the list; on a phone one view at a time (Changes,
// History, Branches), a commit's details full screen, a long press for a commit's actions.
// Loaded only when a Git tab shows (EditorArea).

import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Button } from '../../components/Button';
import { Icon } from '../../components/Icon';
import { Menu, type MenuEntry } from '../../components/Menu';
import { errorMessage } from '../../api';
import { copyAndTell } from '../../lib/contextmenu';
import { prefs } from '../../lib/format';
import { fmt, mod } from '../../lib/keys';
import { useLayout } from '../../lib/layout';
import { gitApi, type GitLogFilter, type GitOpStatus, type GitRefs } from '../../studio/api';
import { mountedPart } from '../../studio/code/partGit';
import type { PartSpecialView } from '../../studio/code/contracts';
import { useWs } from '../../studio/code/useWs';
import type { Workspace } from '../../studio/code/workspace';
import { studioStore, useStudio } from '../../studio/store';
import type { GitCommit } from '../../studio/types';
import { useGitActions } from './actions';
import { CommitDetails, type DetailSubject } from './CommitDetails';
import { CommitTable, useCommitLog } from './CommitTable';
import { ConflictView } from './ConflictView';
import type { DiffMode } from './DiffView';
import { LocalChanges } from './LocalChanges';
import { operationTitle, SEARCH_FIELDS, searchFilter, type SearchField } from './model';
import { RefSidebar } from './RefSidebar';
import type { GitTabShow } from './view';
import '../../styles/gittab.css';

type GitView = Extract<PartSpecialView, { kind: 'git' }>;

/** Narrower than this, the refs are a drawer. */
const NARROW = 900;
const DETAILS_KEY = 'gitTab.details';
const MODE_KEY = 'gitTab.diff';

/** The width of the tab, as it changes. */
function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [w, setW] = useState(1200);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

/** The refs of the repository, read again as it moves. */
function useRefs(pid: string, repo: string, version: number, isRepo: boolean) {
  const [refs, setRefs] = useState<GitRefs | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!isRepo) return;
    let stop = false;
    const timer = window.setTimeout(() => {
      gitApi
        .refs({ pid, repo })
        .then((r) => {
          if (stop) return;
          setRefs(r);
          setError('');
        })
        .catch((err) => !stop && setError(errorMessage(err)));
    }, 150);
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [pid, repo, version, isRepo]);
  useEffect(() => setRefs(null), [pid, repo]);
  return { refs, error };
}

export default function GitTab({ ws, view }: { ws: Workspace; view: GitView }) {
  useWs(ws);
  const { layout } = useLayout();
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const width = useWidth(root);
  const phone = layout === 'phone';
  const narrow = !phone && width < NARROW;

  const [partId, setPartId] = useState(view.part || ws.activePart.partId);
  const part = mountedPart(ws, partId) ?? ws.parts[0];
  const [show, setShow] = useState<GitTabShow>(view.show ?? 'all');
  const [field, setField] = useState<SearchField>('message');
  const [query, setQuery] = useState('');
  const [applied, setApplied] = useState('');
  const [sel, setSel] = useState('');
  const [subject, setSubject] = useState<DetailSubject | null>(null);
  const [mode, setMode] = useState<DiffMode>(() => (prefs.get(MODE_KEY) === 'split' ? 'split' : 'unified'));
  const [detailsH, setDetailsH] = useState(() => Number(prefs.get(DETAILS_KEY)) || 340);
  const [drawer, setDrawer] = useState(false);
  const [phoneView, setPhoneView] = useState<'changes' | 'history' | 'branches'>(view.show === 'changes' ? 'changes' : 'history');
  const [phoneOpen, setPhoneOpen] = useState(false);

  // the tab asked for again (a palette command, the board's Git tile): its part, repo and view
  useEffect(() => {
    if (view.part && mountedPart(ws, view.part)) setPartId(view.part);
    const p = mountedPart(ws, view.part) ?? part;
    if (view.repo !== undefined && p) studioStore.selectGitRepo(p.ref, view.repo);
    if (view.show) {
      setShow(view.show);
      setPhoneView(view.show === 'changes' ? 'changes' : 'history');
      setPhoneOpen(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.tick]);

  const repo = useStudio((s) => (part ? (s.gitRepo[part.ref] ?? '') : ''));
  const repos = useStudio((s) => (part ? s.gitRepos[part.ref]?.items : undefined));
  const target = useMemo(() => ({ pid: part?.ref ?? '', repo }), [part?.ref, repo]);
  const st = (part?.git ?? null) as GitOpStatus | null;
  const version = part?.gitVersion ?? 0;
  const { refs, error: refsError } = useRefs(target.pid, target.repo, version, !!st?.isRepo);
  const filter: GitLogFilter = useMemo(() => searchFilter(field, applied), [field, applied]);
  const log = useCommitLog(target, version, filter);

  // the tab names its part and repository, so a reload brings them back
  useEffect(() => {
    if (!part) return;
    if (view.part !== part.partId || (view.repo ?? '') !== repo) {
      view.part = part.partId;
      if (repo) view.repo = repo;
      else delete view.repo;
      ws.changed();
    }
  }, [part, repo, view, ws]);

  // read again on opening, and each time the changes show (files may have changed outside)
  const showsChanges = show !== 'all' || (phone && phoneView === 'changes');
  useEffect(() => {
    if (!part) return;
    void studioStore.loadGitRepos(part.ref);
    void part.refreshGit();
  }, [part, showsChanges]);

  // a commit picked: the list's first until one is
  useEffect(() => {
    if (!log.items?.length) return;
    if (!sel || (!subject && !log.items.some((c) => c.hash === sel))) {
      const first = log.items[0];
      setSel(first.hash);
      setSubject({ kind: 'commit', hash: first.hash });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [log.items]);
  useEffect(() => {
    setSel('');
    setSubject(null);
  }, [target.pid, target.repo]);

  const conflicts = (st?.files ?? []).filter((f) => f.status === 'conflict').length;
  const changes = (st?.files ?? []).length;

  const host = useMemo(
    () => ({
      target,
      st,
      refs,
      refresh: () => part?.refreshGit(),
      saveAll: () => ws.saveAll(),
      onConflicts: () => {
        setShow('conflicts');
        setPhoneView('changes');
      },
      compare: (c: GitCommit, worktree: boolean) => {
        setShow('all');
        setSel(c.hash);
        setSubject({ kind: 'compare', hash: c.hash, short: c.short, worktree });
        if (phone) setPhoneOpen(true);
      },
    }),
    [target, st, refs, part, ws, phone],
  );
  const actions = useGitActions(host);
  const a = actions.a;

  const selectCommit = useCallback((c: GitCommit | string) => {
    const hash = typeof c === 'string' ? c : c.hash;
    setSel(hash);
    setSubject({ kind: 'commit', hash });
  }, []);

  const pickRef = (sha: string) => {
    setShow('all');
    selectCommit(sha);
    setDrawer(false);
    if (phone) setPhoneOpen(true);
  };

  const pickShow = (s: GitTabShow) => {
    setShow(s);
    setDrawer(false);
  };

  // Mod+F: the search box
  const onKey = (e: React.KeyboardEvent) => {
    if (mod(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      e.stopPropagation();
      setShow('all');
      search.current?.focus();
      search.current?.select();
    }
  };

  const setModeKept = (m: DiffMode) => {
    setMode(m);
    prefs.set(MODE_KEY, m);
  };

  const drag = (e: ReactPointerEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const start = detailsH;
    let last = start;
    const move = (ev: PointerEvent) => {
      last = Math.max(140, Math.min(window.innerHeight - 200, start - (ev.clientY - startY)));
      setDetailsH(last);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      prefs.set(DETAILS_KEY, String(Math.round(last)));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  if (!part) return <div className="gt-msg">This tab belongs to a part this card no longer shows.</div>;

  if (st && !st.isRepo) {
    return (
      <div className="gt-root" ref={root}>
        <div className="gt-msg gt-changes-empty">
          <Icon name="branch" /> {repo || part.name} is not a Git repository. Open Source control to create one.
        </div>
      </div>
    );
  }

  const branch = st?.detached ? 'detached HEAD' : st?.branch || '…';
  const repoLabel = repo ? (repos?.find((r) => r.path === repo)?.name ?? repo) : ws.paths.multi ? part.name : ws.name;
  const branches = refs?.branches ?? [];

  // ---- the pickers ----
  const repoItems = (): MenuEntry[] =>
    ws.parts.flatMap((p): MenuEntry[] => {
      const list = studioStore.get().gitRepos[p.ref]?.items ?? [];
      const head: MenuEntry[] = ws.parts.length > 1 ? [{ type: 'heading', label: p.name }] : [];
      if (list.length <= 1) return [...head, { label: ws.parts.length > 1 ? p.name : ws.name, icon: 'folder', checked: p === part, onSelect: () => setPartId(p.partId) }];
      return [
        ...head,
        ...list.map((r) => ({
          label: r.path || r.name,
          icon: 'folder' as const,
          meta: r.branch,
          checked: p === part && r.path === repo,
          onSelect: () => {
            setPartId(p.partId);
            studioStore.selectGitRepo(p.ref, r.path);
          },
        })),
      ];
    });
  const manyRepos = ws.parts.length > 1 || (repos?.length ?? 0) > 1;

  const branchItems = (): MenuEntry[] => [
    { type: 'heading', label: 'Check out' },
    ...branches.map((b) => ({ label: b.name, icon: 'branch' as const, checked: b.current, onSelect: () => !b.current && a.checkout(b.name) })),
    'sep',
    { label: 'New Branch…', icon: 'plus', onSelect: () => a.open({ kind: 'branch' }) },
  ];

  const busy = a.busy;
  const ahead = st?.ahead ?? 0;
  const behind = st?.behind ?? 0;
  const banner = st?.operation || conflicts ? (
    <div className="gt-banner" role="status">
      <Icon name="branch" />
      <span className="truncate">
        <strong>{operationTitle(st ?? {}) || 'Conflicts'}</strong>
        {conflicts > 0 ? ` · ${conflicts} ${conflicts === 1 ? 'file' : 'files'} with conflicts` : ' · no conflict left'}
      </span>
      <span className="spacer" />
      {conflicts > 0 && show !== 'conflicts' && (
        <Button size="sm" variant="secondary" onClick={() => pickShow('conflicts')}>
          Resolve
        </Button>
      )}
      {st?.operation && (
        <>
          <Button size="sm" variant="danger-ghost" loading={busy === 'abort'} disabled={!!busy} onClick={() => a.operation('abort')}>
            Abort
          </Button>
          {st.operation === 'rebase' && (
            <Button size="sm" variant="ghost" loading={busy === 'skip'} disabled={!!busy} title="Drop the commit the rebase stopped at" onClick={() => a.operation('skip')}>
              Skip
            </Button>
          )}
          <Button size="sm" variant="primary" loading={busy === 'continue'} disabled={!!busy || conflicts > 0} onClick={() => a.operation('continue')}>
            Continue
          </Button>
        </>
      )}
    </div>
  ) : null;

  const sidebar = (
    <RefSidebar refs={refs} show={show} changes={changes} conflicts={conflicts} error={refsError} actions={actions} onShow={(s) => (phone ? (setPhoneView(s === 'changes' || s === 'conflicts' ? 'changes' : 'history'), setShow(s)) : pickShow(s))} onPick={pickRef} />
  );

  // ---- a phone: one view at a time ----
  if (phone) {
    return (
      <div className="gt-root is-phone" ref={root}>
        {phoneOpen && subject ? (
          <div className="gt-phone-commit">
            <header className="gt-phone-head">
              <Button size="sm" variant="ghost" iconOnly icon="chevronLeft" aria-label="Back" onClick={() => setPhoneOpen(false)} />
              <strong className="truncate">{subject.kind === 'commit' ? `Commit ${subject.hash.slice(0, 7)}` : `Compare ${subject.short}`}</strong>
            </header>
            <CommitDetails ws={ws} part={part} target={target} subject={subject} mode="unified" stacked onMode={setModeKept} onSelectHash={selectCommit} />
            {subject.kind === 'commit' && (
              <footer className="gt-phone-actions">
                <Button
                  size="sm"
                  icon="branch"
                  onClick={() => {
                    const c = log.items?.find((x) => x.hash === subject.hash);
                    if (c) a.cherryPick(c);
                  }}
                >
                  Cherry-pick
                </Button>
                <Button size="sm" icon="copy" onClick={() => void copyAndTell(subject.hash)}>
                  Copy SHA
                </Button>
              </footer>
            )}
          </div>
        ) : (
          <>
            <header className="gt-phone-head">
              <Icon name="branch" />
              <strong className="truncate">{repoLabel}</strong>
              <Menu label="Branch" items={branchItems} triggerClassName="gt-branch-pill" trigger={<span className="truncate">{branch}</span>} />
              <span className="spacer" />
              {ahead > 0 && <span className="gt-ab is-ahead tabular">↑{ahead}</span>}
              {behind > 0 && <span className="gt-ab is-behind tabular">↓{behind}</span>}
              <Menu
                label="Git actions"
                items={[
                  { label: 'Fetch', icon: 'download', onSelect: () => a.fetch() },
                  { label: `Pull${behind ? ` (${behind})` : ''}`, icon: 'arrowDown', disabled: !st?.hasRemote, onSelect: () => a.pull() },
                  { label: `Push${ahead ? ` (${ahead})` : ''}`, icon: 'arrowUp', disabled: !st?.hasRemote, onSelect: () => a.push() },
                  'sep',
                  { label: 'Stash…', icon: 'archive', disabled: !changes, onSelect: () => a.open({ kind: 'stash' }) },
                  { label: 'New Branch…', icon: 'plus', onSelect: () => a.open({ kind: 'branch' }) },
                  { label: 'Merge…', icon: 'branch', onSelect: () => a.open({ kind: 'merge', from: '' }) },
                  { label: 'Rebase…', icon: 'branch', disabled: !st?.branch, onSelect: () => a.open({ kind: 'rebase', onto: '' }) },
                ]}
              />
            </header>
            <div className="segmented block gt-phone-seg" role="radiogroup" aria-label="Git view">
              {(
                [
                  ['changes', `Changes${changes ? ` ${changes}` : ''}`],
                  ['history', 'History'],
                  ['branches', 'Branches'],
                ] as const
              ).map(([id, label]) => (
                <button key={id} type="button" role="radio" aria-checked={phoneView === id} className="segmented-item" onClick={() => setPhoneView(id)}>
                  {label}
                </button>
              ))}
            </div>
            {banner}
            <div className="gt-phone-body">
              {phoneView === 'changes' ? (
                show === 'conflicts' && conflicts ? (
                  <ConflictView ws={ws} part={part} target={target} st={st} stacked />
                ) : (
                  <LocalChanges ws={ws} part={part} target={target} st={st} stacked />
                )
              ) : phoneView === 'history' ? (
                <CommitTable
                  log={log}
                  filter={filter}
                  uncommitted={changes}
                  selected={sel}
                  actions={actions}
                  compact
                  onSelect={selectCommit}
                  onOpen={(c) => {
                    selectCommit(c);
                    setPhoneOpen(true);
                  }}
                  onChanges={() => setPhoneView('changes')}
                />
              ) : (
                sidebar
              )}
            </div>
          </>
        )}
        {actions.overlay}
      </div>
    );
  }

  // ---- a tablet or a desktop ----
  return (
    <div className={`gt-root ${narrow ? 'is-narrow' : ''}`} ref={root} onKeyDown={onKey}>
      <div className="gt-toolbar" role="toolbar" aria-label="Git">
        {narrow && <Button size="sm" variant="ghost" iconOnly icon="rows" aria-label="Branches and views" aria-expanded={drawer} onClick={() => setDrawer((v) => !v)} />}
        {manyRepos ? (
          <Menu label="Repository" items={repoItems} triggerClassName="gt-pick gt-pick-repo" trigger={<><Icon name="folder" /><span className="truncate">{repoLabel}</span><Icon name="chevronDown" /></>} />
        ) : (
          <span className="gt-pick gt-pick-repo is-static" title={part.root}>
            <Icon name="folder" />
            <span className="truncate">{repoLabel}</span>
          </span>
        )}
        <Menu label="Current branch" items={branchItems} triggerClassName="gt-pick gt-pick-branch" trigger={<><Icon name="branch" /><span className="truncate">{branch}</span><Icon name="chevronDown" /></>} />
        <span className="gt-sep" />
        <span className="gt-split">
          <Button size="sm" variant="ghost" icon="cloud" aria-label="Fetch" loading={busy === 'fetch'} disabled={!!busy || !st?.hasRemote} onClick={() => a.fetch()}>
            {!narrow && 'Fetch'}
          </Button>
          <Menu
            label="Fetch options"
            icon="chevronDown"
            items={[
              { label: 'Fetch', onSelect: () => a.fetch() },
              { label: 'Fetch and Prune', title: 'Remote branches deleted on the remote go here too', onSelect: () => a.fetch({ prune: true }) },
              { label: 'Fetch All Remotes', onSelect: () => a.fetch({ all: true }) },
            ]}
          />
        </span>
        <span className="gt-split">
          <Button size="sm" variant="ghost" icon="arrowDown" aria-label={behind ? `Pull, ${behind} behind` : 'Pull'} loading={busy === 'pull'} disabled={!!busy || !st?.hasRemote} title={behind ? `Pull ${behind} commit${behind === 1 ? '' : 's'}` : 'Pull'} onClick={() => a.pull()}>
            {!narrow && 'Pull'}
            {behind > 0 && <span className="gt-badge tabular">{behind}</span>}
          </Button>
          <Menu
            label="Pull options"
            icon="chevronDown"
            items={[
              { label: 'Fast-forward Only', meta: 'default', onSelect: () => a.pull('ff-only') },
              { label: 'Merge', onSelect: () => a.pull('merge') },
              { label: 'Rebase', onSelect: () => a.pull('rebase') },
            ]}
          />
        </span>
        <Button size="sm" variant="ghost" icon="arrowUp" aria-label={st?.upstream || !st?.hasRemote ? (ahead ? `Push, ${ahead} ahead` : 'Push') : 'Publish'} loading={busy === 'push'} disabled={!!busy || !st?.hasRemote || !!st?.detached} title={st?.upstream ? `Push to ${st.upstream}` : 'Publish the branch (sets its upstream)'} onClick={() => a.push()}>
          {!narrow && (st?.upstream || !st?.hasRemote ? 'Push' : 'Publish')}
          {ahead > 0 && <span className="gt-badge tabular">{ahead}</span>}
        </Button>
        <span className="gt-sep" />
        <Button size="sm" variant="ghost" icon="archive" aria-label="Stash" disabled={!!busy || !changes} onClick={() => a.open({ kind: 'stash' })}>
          {!narrow && 'Stash'}
        </Button>
        <Button size="sm" variant="ghost" icon="plus" aria-label="Branch" disabled={!!busy} title="New branch" onClick={() => a.open({ kind: 'branch' })}>
          {!narrow && 'Branch'}
        </Button>
        <Button size="sm" variant="ghost" icon="branch" aria-label="Merge" disabled={!!busy} onClick={() => a.open({ kind: 'merge', from: '' })}>
          {!narrow && 'Merge'}
        </Button>
        <Button size="sm" variant="ghost" icon="loop" aria-label="Rebase" disabled={!!busy || !st?.branch} onClick={() => a.open({ kind: 'rebase', onto: '' })}>
          {!narrow && 'Rebase'}
        </Button>
        <span className="spacer" />
        <form
          className="gt-search"
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            setShow('all');
            setApplied(query);
          }}
        >
          <Menu
            label="Search in"
            items={SEARCH_FIELDS.map((f) => ({ label: f.label, title: f.hint, checked: field === f.id, onSelect: () => setField(f.id) }))}
            triggerClassName="gt-search-field"
            trigger={
              <>
                <Icon name="search" />
                <span>{SEARCH_FIELDS.find((f) => f.id === field)?.label}</span>
              </>
            }
          />
          <input
            ref={search}
            className="gt-search-input"
            aria-label="Search commits"
            placeholder="Search commits…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (!e.target.value) setApplied('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.stopPropagation();
                setQuery('');
                setApplied('');
              }
            }}
          />
          {query ? (
            <button
              type="button"
              className="gt-search-clear"
              aria-label="Clear the search"
              onClick={() => {
                setQuery('');
                setApplied('');
              }}
            >
              <Icon name="close" />
            </button>
          ) : (
            <kbd className="gt-kbd">{fmt('Mod+F')}</kbd>
          )}
        </form>
      </div>
      {banner}
      <div className="gt-body">
        {(!narrow || drawer) && (
          <>
            {narrow && <div className="gt-scrim" onClick={() => setDrawer(false)} />}
            <div className={`gt-side-wrap ${narrow ? 'is-drawer' : ''}`}>{sidebar}</div>
          </>
        )}
        <div className="gt-main">
          {show === 'changes' ? (
            <LocalChanges ws={ws} part={part} target={target} st={st} stacked={narrow} />
          ) : show === 'conflicts' ? (
            <ConflictView ws={ws} part={part} target={target} st={st} stacked={narrow} />
          ) : (
            <>
              <CommitTable log={log} filter={filter} uncommitted={changes} selected={sel} actions={actions} onSelect={selectCommit} onChanges={() => setShow('changes')} />
              {subject && (
                <>
                  <div className="gt-resize" role="separator" aria-orientation="horizontal" aria-label="Resize the details" onPointerDown={drag} />
                  <div className="gt-details-wrap" style={{ height: detailsH }}>
                    <CommitDetails ws={ws} part={part} target={target} subject={subject} mode={mode} stacked={narrow} onMode={setModeKept} onSelectHash={selectCommit} />
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
      {actions.overlay}
    </div>
  );
}


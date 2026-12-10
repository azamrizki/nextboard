// The Git tab's left side, as in Fork: Local Changes, All Commits (and Conflicts while there are
// some), then Branches, Remotes, Tags, Stashes, Submodules and Worktrees, each folding, with its
// count. Every row has the app's menu (right-click, or a long press on a touch screen); a branch
// checks out on a double-click.

import { useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../../components/Icon';
import { copyAndTell, useContextMenu } from '../../lib/contextmenu';
import { prefs } from '../../lib/format';
import type { GitRefs } from '../../studio/api';
import type { GitActions } from './actions';
import type { GitTabShow } from './view';

type Section = 'branches' | 'remotes' | 'tags' | 'stashes' | 'submodules' | 'worktrees';
const FOLDED_KEY = 'gitTab.folded';

function readFolded(): Set<Section> {
  try {
    const v = JSON.parse(prefs.get(FOLDED_KEY) ?? '') as unknown;
    return new Set(Array.isArray(v) ? (v as Section[]) : ['submodules', 'worktrees']);
  } catch {
    return new Set(['submodules', 'worktrees']);
  }
}

function Group({ id, title, count, folded, onToggle, children }: { id: Section; title: string; count: number; folded: boolean; onToggle: (id: Section) => void; children: ReactNode }) {
  return (
    <section className="gt-side-group" aria-label={title}>
      <button type="button" className="gt-side-head" aria-expanded={!folded} onClick={() => onToggle(id)}>
        <Icon name={folded ? 'chevronRight' : 'chevronDown'} />
        <span>{title}</span>
        <span className="spacer" />
        <span className="tabular">{count}</span>
      </button>
      {!folded && (count ? children : <div className="gt-side-none">None</div>)}
    </section>
  );
}

function Row({ icon, label, title, current, indent, after, data, onClick, onDoubleClick }: { icon?: IconName; label: ReactNode; title?: string; current?: boolean; indent?: boolean; after?: ReactNode; data: string; onClick?: () => void; onDoubleClick?: () => void }) {
  return (
    <button type="button" className={`gt-side-row ${current ? 'is-current' : ''} ${indent ? 'is-indent' : ''}`} data-ref={data} title={title} onClick={onClick} onDoubleClick={onDoubleClick}>
      {icon ? <Icon name={icon} /> : <span className="gt-side-gap" />}
      <span className="truncate">{label}</span>
      {after}
    </button>
  );
}

export function RefSidebar({
  refs,
  show,
  changes,
  conflicts,
  error,
  actions,
  onShow,
  onPick,
}: {
  refs: GitRefs | null;
  show: GitTabShow;
  changes: number;
  conflicts: number;
  error: string;
  actions: GitActions;
  onShow: (s: GitTabShow) => void;
  /** A ref picked: its commit is shown in All Commits. */
  onPick: (sha: string) => void;
}) {
  const [folded, setFolded] = useState(readFolded);
  const root = useRef<HTMLDivElement>(null);
  const toggle = (id: Section) =>
    setFolded((cur) => {
      const n = new Set(cur);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      prefs.set(FOLDED_KEY, JSON.stringify([...n]));
      return n;
    });

  const branches = refs?.branches ?? [];
  const remotes = refs?.remotes ?? [];
  const tags = refs?.tags ?? [];
  const stashes = refs?.stashes ?? [];
  const submodules = refs?.submodules ?? [];
  const worktrees = refs?.worktrees ?? [];

  useContextMenu(root, (req) => {
    const el = req.target.closest<HTMLElement>('[data-ref]');
    const id = el?.dataset.ref ?? '';
    const [kind, ...rest] = id.split(':');
    const name = rest.join(':');
    if (kind === 'branch') {
      const b = branches.find((x) => x.name === name);
      return b ? { label: `Branch ${b.name}`, items: actions.branchMenu(b) } : null;
    }
    if (kind === 'remote') {
      for (const r of remotes) {
        const b = (r.branches ?? []).find((x) => x.ref === name);
        if (b) return { label: `Remote branch ${b.ref}`, items: actions.remoteBranchMenu(r.name, b.name, b.ref) };
      }
      return null;
    }
    if (kind === 'tag') {
      const t = tags.find((x) => x.name === name);
      return t ? { label: `Tag ${t.name}`, items: actions.tagMenu(t) } : null;
    }
    if (kind === 'stash') {
      const s = stashes.find((x) => x.ref === name);
      return s ? { label: `Stash ${s.ref}`, items: actions.stashMenu(s) } : null;
    }
    if (kind === 'path') return { label: name, items: [{ label: 'Copy Path', icon: 'copy', onSelect: () => void copyAndTell(name) }] };
    return null;
  });

  return (
    <nav className="gt-side nowheel" ref={root} aria-label="Branches and views">
      <button type="button" className={`gt-side-view ${show === 'changes' ? 'is-on' : ''}`} aria-current={show === 'changes' ? 'true' : undefined} onClick={() => onShow('changes')}>
        <Icon name="pencil" />
        <span>Local Changes</span>
        <span className="spacer" />
        <span className="tabular">{changes}</span>
      </button>
      <button type="button" className={`gt-side-view ${show === 'all' ? 'is-on' : ''}`} aria-current={show === 'all' ? 'true' : undefined} onClick={() => onShow('all')}>
        <Icon name="history" />
        <span>All Commits</span>
      </button>
      {conflicts > 0 && (
        <button type="button" className={`gt-side-view is-conflict ${show === 'conflicts' ? 'is-on' : ''}`} aria-current={show === 'conflicts' ? 'true' : undefined} onClick={() => onShow('conflicts')}>
          <Icon name="alertCircle" />
          <span>Conflicts</span>
          <span className="spacer" />
          <span className="tabular">{conflicts}</span>
        </button>
      )}
      {error && (
        <p className="gt-side-none" role="alert">
          {error}
        </p>
      )}
      <Group id="branches" title="Branches" count={branches.length} folded={folded.has('branches')} onToggle={toggle}>
        {branches.map((b) => (
          <Row
            key={b.name}
            data={`branch:${b.name}`}
            icon={b.current ? 'check' : undefined}
            current={b.current}
            label={b.name}
            title={`${b.name}${b.upstream ? ` → ${b.upstream}` : ', not published'}${b.gone ? ' (gone on the remote)' : ''} · double-click to check out`}
            onClick={() => onPick(b.sha)}
            onDoubleClick={() => !b.current && actions.a.checkout(b.name)}
            after={
              b.gone ? (
                <span className="gt-side-tag">gone</span>
              ) : !b.upstream ? (
                <span className="gt-side-tag">local</span>
              ) : b.ahead || b.behind ? (
                <span className="gt-side-ab tabular">
                  {b.ahead > 0 && <span className="is-ahead">↑{b.ahead}</span>}
                  {b.behind > 0 && <span className="is-behind">↓{b.behind}</span>}
                </span>
              ) : null
            }
          />
        ))}
      </Group>
      <Group id="remotes" title="Remotes" count={remotes.length} folded={folded.has('remotes')} onToggle={toggle}>
        {remotes.map((r) => (
          <div key={r.name} className="gt-side-remote">
            <Row data={`path:${r.fetchUrl}`} icon="cloud" label={r.name} title={r.fetchUrl} />
            {(r.branches ?? [])
              .filter((b) => b.name !== 'HEAD')
              .map((b) => (
                <Row key={b.ref} data={`remote:${b.ref}`} indent label={b.name} title={`${b.ref} · double-click to check out as a local branch`} onClick={() => onPick(b.sha)} onDoubleClick={() => actions.a.checkoutTracking(b.ref)} />
              ))}
          </div>
        ))}
      </Group>
      <Group id="tags" title="Tags" count={tags.length} folded={folded.has('tags')} onToggle={toggle}>
        {tags.map((t) => (
          <Row key={t.name} data={`tag:${t.name}`} icon="tag" label={t.name} title={t.message || t.name} onClick={() => onPick(t.sha)} />
        ))}
      </Group>
      <Group id="stashes" title="Stashes" count={stashes.length} folded={folded.has('stashes')} onToggle={toggle}>
        {stashes.map((s) => (
          <Row key={s.ref} data={`stash:${s.ref}`} icon="archive" label={s.message || s.ref} title={`${s.ref}: ${s.message}`} onClick={() => onPick(s.sha)} />
        ))}
      </Group>
      <Group id="submodules" title="Submodules" count={submodules.length} folded={folded.has('submodules')} onToggle={toggle}>
        {submodules.map((s) => (
          <Row key={s.path} data={`path:${s.path}`} icon="folder" label={s.path} title={`${s.path} · ${s.status}`} after={s.status !== 'clean' ? <span className="gt-side-tag">{s.status}</span> : null} />
        ))}
      </Group>
      <Group id="worktrees" title="Worktrees" count={worktrees.length} folded={folded.has('worktrees')} onToggle={toggle}>
        {worktrees.map((w) => (
          <Row key={w.path} data={`path:${w.path}`} icon="folderOpen" current={w.current} label={w.branch || w.sha.slice(0, 7)} title={w.path} />
        ))}
      </Group>
    </nav>
  );
}

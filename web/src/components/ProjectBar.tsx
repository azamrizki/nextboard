// Header controls inside a project: project switcher + workspace tabs (add, double-click
// or F2 to rename ≤ 24 chars, close with confirmation, Ctrl+Shift+←/→ to reorder). A tab's
// right-click menu (a long press on a touch screen) does all of that too. Phones get one
// switcher for the project and its workspaces instead (PhoneSwitcher).

import { mod } from '../lib/keys';
import { useLayout } from '../lib/layout';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { api, errorMessage } from '../api';
import { BadgeMark, badgeSections } from '../home/badges';
import { groupChain, groupTree, sortProjects, useCollapsedGroups, useMenuBy, useMenuSort, type GroupNode } from '../home/groups';
import { projectParts } from '../lib/parts';
import { renameTo, useRenameDraft } from '../lib/renameDraft';
import { boardPath, navigate } from '../lib/router';
import { openBoard, openCode, openProject } from '../home/OpenChoice';
import { ProjectIcon } from '../home/ProjectArt';
import type { CloseAllPreview, Project, Workspace } from '../lib/types';
import { isActive } from '../agents/state';
import { store, useMachines, useProjectBadges, useProjectGroups, useProjects } from '../store';
import { useSessionsValue } from '../orch/hooks';
import { Button } from './Button';
import { ConfirmDialog } from './ConfirmDialog';
import { TextField } from './form';
import { Icon } from './Icon';
import { ContextMenu, type MenuEntry } from './Menu';
import { Modal } from './Modal';
import { toast } from './Toast';

export const NAME_MAX = 24;

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** Asks before closing every board of a project; the hub says what would end. */
function CloseAllBoards({ project, onClose }: { project: Project; onClose: () => void }) {
  const [what, setWhat] = useState<CloseAllPreview | null>(null);
  useEffect(() => {
    let live = true;
    api
      .closeAllPreview(project.id)
      .then((p) => {
        if (live) setWhat(p);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [project.id]);

  const boards = what?.boards ?? project.workspaces?.length ?? 1;
  const nothing = !!what && boards === 1 && !what.tiles && !what.sessions && !what.apps && !what.loops;

  const close = async () => {
    if (nothing) return;
    const r = await api.closeAllBoards(project.id);
    store.patchProject(project.id, (p) => ({ ...p, workspaces: [r.workspace] }));
    navigate(boardPath(project.id, r.workspace.id), true);
    toast.success(`${count(r.closed, 'board')} closed.${r.archived ? ` ${r.archived} in Home › Archive.` : ''}`);
  };

  return (
    <ConfirmDialog title={`Close all boards of “${project.name}”?`} confirmLabel="Close all boards" danger onClose={onClose} onConfirm={close}>
      {nothing ? (
        <p>This project has one empty board, so nothing changes.</p>
      ) : (
        <div className="stack">
          <p>
            {boards === 1 ? (
              <>
                <strong>The board</strong> closes and one empty board stays.
              </>
            ) : (
              <>
                <strong>All {boards} boards</strong> close and one empty board stays.
              </>
            )}
          </p>
          {what ? (
            <ul className="plain">
              {what.sessions > 0 && (
                <li>
                  <strong>{count(what.sessions, 'terminal')}</strong> {what.sessions === 1 ? 'ends' : 'end'}
                  {what.running ? ` (${what.running} running)` : ''}
                </li>
              )}
              {what.apps > 0 && (
                <li>
                  <strong>{count(what.apps, 'desktop app')}</strong> {what.apps === 1 ? 'closes' : 'close'}
                </li>
              )}
              {what.loops > 0 && (
                <li>
                  <strong>{count(what.loops, 'running loop')}</strong> {what.loops === 1 ? 'stops' : 'stop'}
                </li>
              )}
              {what.tiles > 0 && (
                <li>
                  <strong>{count(what.tiles, 'tile')}</strong> {what.tiles === 1 ? 'moves' : 'move'} to the archive
                </li>
              )}
            </ul>
          ) : (
            <p>Terminals, desktop apps and running loops on them end.</p>
          )}
          <p>Restore tiles from Home › Archive; terminals do not come back. Files on disk are not touched.</p>
        </div>
      )}
    </ConfirmDialog>
  );
}

/**
 * Where a project picked in the switcher opens: "ask" (the board header) goes the way the hub's
 * setting says, or asks (home/OpenChoice.tsx); "code" (the Code view's top bar) opens its Code
 * view; "board" (an editor card on a board) its board (DESIGN.md §3.19).
 */
export type SwitchTarget = 'ask' | 'board' | 'code';

/** The projects by group, each group open or closed; those with no group under All projects. */
function SwitchMenu({
  x,
  y,
  project,
  onClose,
  onCloseAll,
  first = [],
  target = 'ask',
}: {
  x: number;
  y: number;
  project: Project;
  onClose: () => void;
  onCloseAll?: () => void;
  /** Rows before the projects: the phone switcher's workspaces. */
  first?: MenuEntry[];
  target?: SwitchTarget;
}) {
  const projects = useProjects();
  const machines = useMachines();
  const groups = useProjectGroups();
  const { layout } = useLayout();
  // the current project is always in sight when the menu opens
  const [collapsed, toggle] = useCollapsedGroups(groupChain(groups, project.groupId).map((g) => g.id));
  const [sort, chooseSort] = useMenuSort();
  const [chosenBy, chooseBy] = useMenuBy();
  const badges = useProjectBadges();
  const badgeById = useMemo(() => new Map(badges.map((b) => [b.id, b])), [badges]);
  // with no badge left, sorting or arranging by badge falls back to what it would be without
  const by = badges.length ? chosenBy : 'group';
  const projectSort = sort.projects === 'badge' && (!badges.length || by === 'badge') ? 'name' : sort.projects;
  const { roots, loose } = useMemo(
    () => groupTree(groups, projects, { ...sort, projects: projectSort, badgeName: (p) => (p.badgeId ? badgeById.get(p.badgeId)?.name : undefined) }),
    [groups, projects, sort, projectSort, badgeById],
  );
  const machineName = (id: string) => machines.find((m) => m.id === id)?.name ?? id;

  const projectRow = (p: Project, indent: number): MenuEntry => {
    const parts = projectParts(p);
    return {
      label: p.name,
      icon: 'folder',
      after: p.badgeId && badgeById.get(p.badgeId) ? <BadgeMark badge={badgeById.get(p.badgeId)!} /> : undefined,
      // a project on several machines: its first, and how many more
      meta: machineName(p.machineId) + (parts.length > 1 ? ` +${parts.length - 1}` : ''),
      indent,
      title: parts.length > 1 ? `${p.name}\n${parts.map((pt) => `${pt.name}: ${machineName(pt.machineId)} · ${pt.path}`).join('\n')}` : `${p.name}\n${machineName(p.machineId)} · ${p.path}`,
      checked: p.id === project.id ? true : undefined,
      // the project shown now stays in the view it is shown in
      onSelect: () => (target === 'code' ? openCode(p) : target === 'board' || p.id === project.id ? openBoard(p) : openProject(p)),
    };
  };
  const groupRows = (n: GroupNode): MenuEntry[] => {
    const open = !collapsed.has(n.group.id);
    return [
      {
        label: n.group.name,
        icon: open ? 'chevronDown' : 'chevronRight',
        meta: String(n.total),
        indent: n.depth,
        expanded: open,
        keepOpen: true,
        onSelect: () => toggle(n.group.id),
      },
      ...(open ? [...n.projects.map((p) => projectRow(p, n.depth + 1)), ...n.children.flatMap(groupRows)] : []),
    ];
  };

  const sortRow = (k: 'groups' | 'projects', label: string, recent: string): MenuEntry => ({
    type: 'choice',
    label,
    value: k === 'projects' ? projectSort : sort[k],
    options: [
      { value: 'name', label: 'Name', title: 'A to Z' },
      { value: 'recent', label: 'Recent', title: recent },
      ...(k === 'projects' && badges.length && by === 'group' ? [{ value: 'badge', label: 'Badge', title: 'By badge, A to Z; those without one last' }] : []),
    ],
    onSelect: (v) => chooseSort(k, v === 'recent' || v === 'badge' ? v : 'name'),
  });

  // by badge: a section per badge, A to Z, then the projects without one
  const badgeTree = (): MenuEntry[] =>
    badgeSections(sortProjects(projects, projectSort), badges).flatMap((sec) => [
      sec.badge ? ({ type: 'heading', label: `${sec.badge.name} · ${sec.projects.length}`, node: <BadgeMark badge={sec.badge} /> } as const) : ({ type: 'heading', label: 'No badge' } as const),
      ...sec.projects.map((p) => projectRow(p, 0)),
    ]);
  const tree: MenuEntry[] =
    by === 'badge'
      ? badgeTree()
      : [...roots.flatMap(groupRows), ...(loose.length ? [{ type: 'heading', label: 'All projects' } as const, ...loose.map((p) => projectRow(p, 0))] : [])];
  const byRow: MenuEntry = {
    type: 'choice',
    label: 'Group by',
    value: by,
    options: [
      { value: 'group', label: 'Group', title: 'By your groups' },
      { value: 'badge', label: 'Badge', title: 'By badge; those without one last' },
    ],
    onSelect: (v) => chooseBy(v === 'badge' ? 'badge' : 'group'),
  };
  const sorts: MenuEntry[] = [
    ...(badges.length ? [byRow] : []),
    ...(roots.length && by === 'group' ? [sortRow('groups', 'Sort groups', 'The group with the project opened last first')] : []),
    ...(projects.length > 1 ? [sortRow('projects', 'Sort projects', 'The project opened last first')] : []),
  ];

  // in an editor (the Code view, an editor card): which view a pick opens, and the other view of this project
  const items: MenuEntry[] =
    target === 'ask'
      ? [
          ...first,
          { label: 'Home', icon: 'home', onSelect: () => navigate('/') },
          'sep',
          ...tree,
          'sep',
          ...sorts,
          ...(sorts.length ? (['sep'] as const) : []),
          { label: 'Add project…', icon: 'plus', onSelect: () => navigate('/?add=1') },
          { label: 'Settings', icon: 'sliders', onSelect: () => navigate('/settings') },
          ...(onCloseAll ? (['sep', { label: 'Close all boards…', icon: 'close', danger: true, onSelect: onCloseAll }] as MenuEntry[]) : []),
        ]
      : [
          { type: 'heading', label: target === 'code' ? 'Switch project · opens in Code view' : 'Switch project · opens its board' },
          ...tree,
          'sep',
          target === 'code'
            ? { label: `Open ${project.name} in Board view`, icon: 'grid', onSelect: () => openBoard(project) }
            : { label: `Open ${project.name} in Code view`, icon: 'code', onSelect: () => openCode(project) },
          { label: 'All projects (Home)', icon: 'home', onSelect: () => navigate('/') },
          ...(sorts.length ? (['sep', ...sorts] as MenuEntry[]) : []),
        ];

  // a tablet: a sheet nearly the size of the screen, the same margin on every side
  return <ContextMenu x={x} y={y} label="Switch project" items={items} onClose={onClose} anchored sheet={layout === 'tablet'} className="project-switch-menu" />;
}

/**
 * The project switcher of the Code view's top bar (DESIGN.md §3.19; target "code"). The same menu
 * as the board header's, without the board's own rows. label: what the button shows, the
 * project's name by default. An editor card on a board has none: its title only says the project.
 */
export function EditorProjectSwitch({ project, target, label, className }: { project: Project; target: 'board' | 'code'; label?: ReactNode; className?: string }) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const ref = useRef<HTMLButtonElement>(null);
  const parts = projectParts(project);
  return (
    <>
      <button
        ref={ref}
        type="button"
        // in a card on a board, not the header's .project-switch: that one stays the page's switcher
        className={`${target === 'code' ? 'project-switch' : ''} editor-switch ${className ?? ''}`}
        aria-haspopup="menu"
        aria-expanded={!!menu}
        aria-label={`Project ${project.name}. Switch project`}
        title={parts.length > 1 ? `${project.name} — ${parts.map((pt) => pt.name).join(', ')}` : `${project.name} — ${project.path}`}
        onClick={() => {
          const r = ref.current!.getBoundingClientRect();
          setMenu(menu ? null : { x: r.left, y: r.bottom + 6 });
        }}
      >
        <ProjectIcon project={project} className="editor-switch-icon" />
        <span className="truncate">{label ?? project.name}</span>
        {parts.length > 1 && target === 'code' && <span className="editor-switch-meta">· {parts.length} parts</span>}
        <Icon name="chevronDown" className="chev" />
      </button>
      {menu && <SwitchMenu x={menu.x} y={menu.y} project={project} target={target} onClose={() => setMenu(null)} />}
    </>
  );
}

export function ProjectSwitcher({ project }: { project: Project }) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [closingAll, setClosingAll] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);

  return (
    <>
      <button
        ref={ref}
        type="button"
        className="project-switch"
        aria-haspopup="menu"
        aria-expanded={!!menu}
        title={projectParts(project).length > 1 ? `${project.name} — ${projectParts(project).map((pt) => pt.name).join(', ')}` : `${project.name} — ${project.path}`}
        onClick={() => {
          const r = ref.current!.getBoundingClientRect();
          setMenu(menu ? null : { x: r.left, y: r.bottom + 6 });
        }}
      >
        <ProjectIcon project={project} className="editor-switch-icon" />
        <span className="truncate">{project.name}</span>
        {(project.parts?.length ?? 0) > 1 && <span className="editor-switch-meta">· {project.parts!.length} parts</span>}
        <Icon name="chevronDown" className="chev" />
      </button>
      {menu && <SwitchMenu x={menu.x} y={menu.y} project={project} onClose={() => setMenu(null)} onCloseAll={() => setClosingAll(true)} />}
      {closingAll && <CloseAllBoards project={project} onClose={() => setClosingAll(false)} />}
    </>
  );
}

/** What every workspace control does: add, rename, move, close (with its confirmation). */
function useWorkspaceActions(project: Project, activeId?: string) {
  const workspaces = project.workspaces ?? [];
  // [terminals, working] per workspace as one string, so that a busy agent's session events
  // re-render the bar only when a count changes
  const countsKey = useSessionsValue((all) => {
    const counts: Record<string, [number, number]> = {};
    for (const w of workspaces) counts[w.id] = [0, 0];
    for (const s of Object.values(all)) {
      const c = s.workspaceId && Object.hasOwn(counts, s.workspaceId) ? counts[s.workspaceId] : undefined;
      if (!c) continue;
      c[0]++;
      if (isActive(s)) c[1]++;
    }
    return JSON.stringify(counts);
  });
  const counts = useMemo(() => JSON.parse(countsKey) as Record<string, [number, number] | undefined>, [countsKey]);
  const [closing, setClosing] = useState<Workspace | null>(null);
  const [adding, setAdding] = useState(false);

  const terminalsIn = (w: Workspace) => Math.max(w.sessionCount ?? 0, counts[w.id]?.[0] ?? 0);
  const workingIn = (w: Workspace) => counts[w.id]?.[1] ?? 0;

  const add = async () => {
    if (adding) return;
    setAdding(true);
    try {
      const w = await api.createWorkspace(project.id);
      // onto the project as it is now: another tab may have added or renamed one meanwhile
      store.patchProject(project.id, (p) => ({ ...p, workspaces: [...(p.workspaces ?? []).filter((x) => x.id !== w.id), w] }));
      navigate(boardPath(project.id, w.id));
    } catch (err) {
      toast.error(`Could not add a workspace: ${errorMessage(err)}`);
    } finally {
      setAdding(false);
    }
  };

  const rename = async (w: Workspace, name: string) => {
    const v = name.trim().slice(0, NAME_MAX);
    if (!v || v === w.name) return;
    store.patchProject(project.id, (p) => ({ ...p, workspaces: (p.workspaces ?? []).map((x) => (x.id === w.id ? { ...x, name: v } : x)) }));
    try {
      await api.updateWorkspace(w.id, { name: v });
    } catch (err) {
      toast.error(`Could not rename the workspace: ${errorMessage(err)}`);
    }
  };

  const move = async (w: Workspace, index: number) => {
    if (index < 0 || index >= workspaces.length) return;
    store.patchProject(project.id, (p) => {
      const list = (p.workspaces ?? []).filter((x) => x.id !== w.id);
      list.splice(index, 0, p.workspaces?.find((x) => x.id === w.id) ?? w);
      return { ...p, workspaces: list };
    });
    try {
      await api.updateWorkspace(w.id, { index });
    } catch (err) {
      toast.error(`Could not move the workspace: ${errorMessage(err)}`);
    }
  };

  const close = async (w: Workspace) => {
    await api.deleteWorkspace(w.id);
    store.patchProject(project.id, (p) => ({ ...p, workspaces: (p.workspaces ?? []).filter((x) => x.id !== w.id) }));
    const rest = (store.getState().projects[project.id]?.workspaces ?? workspaces).filter((x) => x.id !== w.id);
    if (w.id === activeId && rest.length) {
      const i = Math.max(0, workspaces.findIndex((x) => x.id === w.id) - 1);
      navigate(boardPath(project.id, rest[Math.min(i, rest.length - 1)].id), true);
    }
    toast.success(`Workspace “${w.name}” closed. Its board is in the archive.`);
  };

  const dialog: ReactNode = closing && (
    <ConfirmDialog title={`Close “${closing.name}”?`} confirmLabel="Close workspace" danger onClose={() => setClosing(null)} onConfirm={() => close(closing)}>
      {(() => {
        const n = terminalsIn(closing);
        return (
          <p>
            {n > 0 ? (
              <>
                <strong>{n === 1 ? '1 terminal' : `${n} terminals`}</strong> in this workspace will end.{' '}
              </>
            ) : null}
            Its board moves to the archive; you can restore it from Home › Archive. Desktop apps shown only here close. Files on disk are not touched.
          </p>
        );
      })()}
    </ConfirmDialog>
  );

  return { workspaces, adding, add, rename, move, terminalsIn, workingIn, requestClose: setClosing, dialog };
}

/** workspace is the live one: renamed elsewhere meanwhile, the field shows it until typed in. */
function RenameWorkspaceDialog({ workspace, onSave, onClose }: { workspace: Workspace; onSave: (name: string) => void; onClose: () => void }) {
  const draft = useRenameDraft(workspace.name);
  return (
    <Modal
      title="Rename workspace"
      icon="pencil"
      size="sm"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="ws-rename-form">
            Rename
          </Button>
        </>
      }
    >
      <form
        id="ws-rename-form"
        onSubmit={(e) => {
          e.preventDefault();
          const v = renameTo(draft.typed(), workspace.name, NAME_MAX);
          if (v) onSave(v);
          onClose();
        }}
      >
        <TextField label="Name" value={draft.value} maxLength={NAME_MAX} onChange={(e) => draft.set(e.target.value)} hint={`Up to ${NAME_MAX} characters.`} />
      </form>
    </Modal>
  );
}

export function WorkspaceTabs({ project, activeId }: { project: Project; activeId?: string }) {
  const ws = useWorkspaceActions(project, activeId);
  const { workspaces } = ws;
  const [renaming, setRenaming] = useState<string | null>(null);
  // the tab's name as it is now: renamed in another tab while this field is open, it shows that
  // name, and Enter without typing saves nothing (never the old name back)
  const draft = useRenameDraft(workspaces.find((w) => w.id === renaming)?.name ?? '');
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; w: Workspace; i: number } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // keep the active tab visible
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeId]);

  // a field closed without its blur (the tab went in another tab) leaves no text for the next one
  const startRename = (id: string) => {
    draft.reset();
    setRenaming(id);
  };

  const rename = (w: Workspace) => {
    setRenaming(null);
    const v = renameTo(draft.typed(), w.name, NAME_MAX);
    draft.reset();
    if (v) void ws.rename(w, v);
  };

  const menuFor = (w: Workspace, i: number): MenuEntry[] => [
    { label: 'Rename…', icon: 'pencil', shortcut: 'F2', onSelect: () => startRename(w.id) },
    { label: 'Move left', icon: 'arrowLeft', shortcut: 'Mod+Shift+←', disabled: i === 0, onSelect: () => void ws.move(w, i - 1) },
    { label: 'Move right', icon: 'arrowRight', shortcut: 'Mod+Shift+→', disabled: i === workspaces.length - 1, onSelect: () => void ws.move(w, i + 1) },
    'sep',
    { label: 'Close workspace…', icon: 'close', danger: true, disabled: workspaces.length < 2, onSelect: () => ws.requestClose(w) },
  ];

  const onTabKey = (e: KeyboardEvent<HTMLElement>, w: Workspace, i: number) => {
    const tabs = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []);
    if (mod(e) && e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      void ws.move(w, i + (e.key === 'ArrowLeft' ? -1 : 1));
      return;
    }
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length]?.focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      tabs[e.key === 'Home' ? 0 : tabs.length - 1]?.focus();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      navigate(boardPath(project.id, w.id));
    } else if (e.key === 'F2') {
      e.preventDefault();
      startRename(w.id);
    } else if (e.key === 'Delete' && workspaces.length > 1) {
      e.preventDefault();
      ws.requestClose(w);
    }
  };

  return (
    <div className="ws-tabs-wrap">
      <div className="ws-tabs" role="tablist" aria-label={`Workspaces of ${project.name}`} ref={listRef} data-longpress="">
        {workspaces.map((w, i) => {
          const active = w.id === activeId;
          const n = ws.terminalsIn(w);
          const working = ws.workingIn(w);
          return (
            <div key={w.id} className={`ws-tab ${active ? 'active' : ''}`}>
              {renaming === w.id ? (
                <input
                  className="control control-sm ws-rename"
                  value={draft.value}
                  autoFocus
                  maxLength={NAME_MAX}
                  aria-label="Workspace name"
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => draft.set(e.target.value)}
                  onBlur={() => rename(w)}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === 'Enter') e.currentTarget.blur();
                    else if (e.key === 'Escape') {
                      draft.reset();
                      setRenaming(null);
                    }
                  }}
                />
              ) : (
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  className="ws-tab-btn"
                  title={`${w.name}${n ? ` · ${working} of ${n} terminal${n === 1 ? '' : 's'} active` : ''} — double-click to rename`}
                  onClick={() => navigate(boardPath(project.id, w.id))}
                  onDoubleClick={() => startRename(w.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setTabMenu({ x: e.clientX, y: e.clientY, w, i });
                  }}
                  onKeyDown={(e) => onTabKey(e, w, i)}
                >
                  <span className="truncate">{w.name}</span>
                  {working > 0 && <span className="ws-count tabular" aria-label={`${working} active`}>{working}</span>}
                </button>
              )}
              {workspaces.length > 1 && renaming !== w.id && (
                <button
                  type="button"
                  className="ws-close"
                  tabIndex={-1}
                  aria-label={`Close workspace ${w.name}`}
                  title="Close workspace"
                  onClick={() => ws.requestClose(w)}
                >
                  <Icon name="close" />
                </button>
              )}
            </div>
          );
        })}
      </div>
      <button type="button" className="ws-add" aria-label="New workspace" title="New workspace" disabled={ws.adding} onClick={() => void ws.add()}>
        <Icon name="plus" />
      </button>
      {tabMenu && <ContextMenu x={tabMenu.x} y={tabMenu.y} label={`Workspace ${tabMenu.w.name}`} items={menuFor(tabMenu.w, tabMenu.i)} onClose={() => setTabMenu(null)} />}
      {ws.dialog}
    </div>
  );
}

/** Phones: one button for the project and its workspace, and one menu for both. inline: on one row ("Shop API / Main"), as a narrow header has it. */
export function PhoneSwitcher({ project, activeId, inline }: { project: Project; activeId?: string; inline?: boolean }) {
  const ws = useWorkspaceActions(project, activeId);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [renamingId, setRenaming] = useState<string | null>(null);
  const [closingAll, setClosingAll] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const active = ws.workspaces.find((w) => w.id === activeId);
  const renaming = ws.workspaces.find((w) => w.id === renamingId);

  const first: MenuEntry[] = [
    { type: 'heading', label: `Workspaces of ${project.name}` },
    ...ws.workspaces.map((w): MenuEntry => {
      const working = ws.workingIn(w);
      return {
        label: w.name,
        icon: 'layers',
        checked: w.id === activeId ? true : undefined,
        meta: working ? `${working} active` : undefined,
        onSelect: () => navigate(boardPath(project.id, w.id)),
      };
    }),
    { label: 'New workspace', icon: 'plus', disabled: ws.adding, onSelect: () => void ws.add() },
    ...(active
      ? ([
          { label: `Rename “${active.name}”…`, icon: 'pencil', onSelect: () => setRenaming(active.id) },
          { label: `Close “${active.name}”…`, icon: 'close', danger: true, disabled: ws.workspaces.length < 2, onSelect: () => ws.requestClose(active) },
        ] as MenuEntry[])
      : []),
    'sep',
  ];

  return (
    <>
      <button
        ref={ref}
        type="button"
        className={`project-switch phone-switch ${inline ? 'is-inline' : ''}`}
        aria-haspopup="menu"
        aria-expanded={!!menu}
        aria-label={`Project ${project.name}${active ? `, workspace ${active.name}` : ''}. Switch`}
        title={`${project.name}${active ? ` / ${active.name}` : ''}`}
        onClick={() => {
          const r = ref.current!.getBoundingClientRect();
          setMenu(menu ? null : { x: r.left, y: r.bottom + 6 });
        }}
      >
        {inline ? (
          <>
            <ProjectIcon project={project} className="editor-switch-icon" />
            <span className="truncate">{project.name}</span>
            {active && <span className="editor-switch-meta truncate">/ {active.name}</span>}
          </>
        ) : (
          <>
            <Icon name="folder" />
            <span className="phone-switch-text">
              <span className="truncate">{project.name}</span>
              {active && <span className="phone-switch-ws truncate">{active.name}</span>}
            </span>
          </>
        )}
        <Icon name="chevronDown" className="chev" />
      </button>
      {menu && <SwitchMenu x={menu.x} y={menu.y} project={project} first={first} onClose={() => setMenu(null)} onCloseAll={() => setClosingAll(true)} />}
      {renaming && <RenameWorkspaceDialog workspace={renaming} onSave={(name) => void ws.rename(renaming, name)} onClose={() => setRenaming(null)} />}
      {closingAll && <CloseAllBoards project={project} onClose={() => setClosingAll(false)} />}
      {ws.dialog}
    </>
  );
}

// The app's header, one per layout (DESIGN.md §3.4).
//
//   desktop  floating glass bar: brand + hub chip, navigation, usage, needs-you and live chips,
//            connection, then the notifications bell, the vault key, Settings, theme, the build
//            label (About) and Log out
//   tablet   the same bar on one row, with the vault key and the build label, and Settings,
//            theme, About and Log out (and, inside a project, the other pages) in a "…" menu
//   phone    a bar along the top edge, one row, and outside a project a tab bar along the bottom;
//            icons with number badges, This PC, usage, the connection and the vault in "…"
//
// The bar gives way as it narrows (the header's own width, chrome.css): under 1600 px of window the
// assistant's tag and key, under 1200 the chips' labels (icons and numbers stay), and under 900
// (NARROW) the workspace tabs become one switcher and This PC, usage and the vault move into "…".
//
// Inside a project the navigation gives way to the project switcher and the workspace tabs (a
// phone has one switcher for both). The key button opens the vault on any page, with no
// Credentials card needed.

import { lazy, Suspense, useLayoutEffect, useState } from 'react';
import { AssistantButton } from '../assistant/AssistantButton';
import { useAuth } from '../auth';
import { useLayout } from '../lib/layout';
import { Link, parseRoute, usePath } from '../lib/router';
import type { Project } from '../lib/types';
import { ConnChip } from '../net/ConnChip';
import { Button } from './Button';
import { HubInfoButton } from './HubInfo';
import { openCode } from '../home/OpenChoice';
import { Icon, type IconName } from './Icon';
import { LiveChip } from './LiveChip';
import { MoreMenu, type Moved } from './MoreMenu';
import { NeedsYouChip } from './NeedsYouChip';
import { NotificationsButton } from './NotificationsButton';
import { PhoneSwitcher, ProjectSwitcher, WorkspaceTabs } from './ProjectBar';
import { TabBar } from './TabBar';
import { memoryLinkIntent } from '../memory/preload';
import { HostPill } from '../host/HostPill';
import { USAGE_MACHINE, UsagePill } from '../usage/UsagePill';
import { useVaultStatus } from '../vault/store';

// The vault's screens load, and the vault with them, when the window is first opened.
const VaultWindow = lazy(() => import('../vault/Window').then((m) => ({ default: m.VaultWindow })));

const NAV: { to: string; label: string; icon: IconName; page: string }[] = [
  { to: '/', label: 'Projects', icon: 'grid', page: 'home' },
  { to: '/memory', label: 'Memory', icon: 'brain', page: 'memory' },
  { to: '/machines', label: 'Machines', icon: 'server', page: 'machines' },
  { to: '/devices', label: 'Devices', icon: 'phone', page: 'devices' },
];

export function BrandMark({ large }: { large?: boolean }) {
  return (
    <span className={`brand-mark ${large ? 'lg' : ''}`} aria-hidden="true">
      <Icon name="terminal" />
    </span>
  );
}

interface AppHeaderProps {
  /** Inside a project board: show the project switcher and workspace tabs. */
  project?: Project;
  workspaceId?: string;
}

/** The events connection: signal bars and the round trip to the hub, or reconnecting; a click
 *  opens the details (net/ConnChip.tsx). Also the Code view's top bar. */
export function ConnStatus() {
  return <ConnChip />;
}

function VaultButton() {
  const unlocked = useVaultStatus() === 'unlocked';
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        icon="key"
        className={`vault-button ${unlocked ? 'is-unlocked' : ''}`}
        aria-label={unlocked ? 'Credentials, unlocked' : 'Credentials'}
        title={unlocked ? 'Credentials (unlocked)' : 'Credentials'}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      />
      {open && (
        <Suspense fallback={null}>
          <VaultWindow onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}

/** The header under this width (a window under 900 px, less the bar's margins) is narrow. */
const NARROW = 876;
const PHONE_MOVED: Moved[] = ['host', 'usage', 'conn', 'vault', 'code'];
const NARROW_MOVED: Moved[] = ['host', 'usage', 'vault'];

/** Whether the header is narrow, by its own width; measured before it paints. */
function useNarrow(el: HTMLElement | null): boolean {
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.innerWidth < NARROW + 24);
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => setNarrow(el.getBoundingClientRect().width < NARROW);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return narrow;
}

function PhoneHeader({ project, workspaceId }: AppHeaderProps) {
  return (
    <>
      <header className={`app-header phone-bar ${project ? 'in-project' : ''}`}>
        <div className="brand">
          {project ? (
            <>
              <Link to="/" className="brand-link" aria-label="All projects" title="All projects">
                <BrandMark />
              </Link>
              <PhoneSwitcher project={project} activeId={workspaceId} />
            </>
          ) : (
            <>
              <BrandMark />
              <span className="brand-name">NextBoard</span>
            </>
          )}
        </div>
        <div className="header-right">
          <AssistantButton compact />
          <NeedsYouChip />
          <LiveChip />
          <NotificationsButton />
          <MoreMenu project={project} moved={PHONE_MOVED} />
        </div>
      </header>
      {!project && <TabBar />}
    </>
  );
}

export function AppHeader({ project, workspaceId }: AppHeaderProps) {
  const { hub } = useAuth();
  const { layout } = useLayout();
  const page = parseRoute(usePath()).page;
  const [el, setEl] = useState<HTMLElement | null>(null);
  const narrow = useNarrow(el);
  const inProject = !!project;

  if (layout === 'phone') return <PhoneHeader project={project} workspaceId={workspaceId} />;
  const desktop = layout === 'desktop';
  const moved = narrow ? NARROW_MOVED : undefined;

  return (
    <header ref={setEl} className={`app-header ${inProject ? 'in-project' : ''}`}>
      <div className="brand">
        {inProject ? (
          <Link to="/" className="brand-link" aria-label="All projects" title="All projects">
            <BrandMark />
          </Link>
        ) : (
          <>
            <BrandMark />
            <span className="brand-name">NextBoard</span>
            {hub && (
              <span className="badge hub-chip truncate" title={`Hub: ${hub.name}`}>
                {hub.name}
              </span>
            )}
          </>
        )}
        {/* narrow: the project and its workspace on one switcher, as a phone has it */}
        {project && (narrow ? <PhoneSwitcher project={project} activeId={workspaceId} inline /> : <ProjectSwitcher project={project} />)}
      </div>

      {project ? (
        <>
          {!narrow && (
            <nav className="app-tabs" aria-label="Workspaces">
              <WorkspaceTabs project={project} activeId={workspaceId} />
            </nav>
          )}
          {/* Board | Code, as the Code view's bar has it: this page is the board */}
          <div className="segmented sm board-views" role="group" aria-label="View">
            <span className="segmented-item" aria-current="page" title="Board view">
              <Icon name="grid" />
              <span className="board-views-label">Board</span>
            </span>
            <button type="button" className="segmented-item" aria-label="Code" title="Open this project in the Code view" onClick={() => openCode(project)}>
              <Icon name="code" />
              <span className="board-views-label">Code</span>
            </button>
          </div>
        </>
      ) : (
        <nav className="app-nav" aria-label="Main">
          <div className="segmented">
            {NAV.map((n) => (
              <Link key={n.to} to={n.to} className="segmented-item" aria-current={page === n.page ? 'page' : undefined} title={n.label} {...(n.page === 'memory' ? memoryLinkIntent : {})}>
                <Icon name={n.icon} />
                <span className="nav-label">{n.label}</span>
              </Link>
            ))}
          </div>
        </nav>
      )}

      <div className="header-right">
        <AssistantButton />
        {!narrow && <HostPill />}
        {!narrow && <UsagePill machineId={USAGE_MACHINE} />}
        <NeedsYouChip />
        <LiveChip />
        <ConnStatus />
        <div className="header-actions">
          <NotificationsButton />
          {!narrow && <VaultButton />}
          {desktop ? (
            <>
              <Link
                to="/settings"
                className="btn btn-ghost btn-sm btn-icon settings-link"
                aria-label="Settings"
                title="Settings"
                aria-current={page === 'settings' ? 'page' : undefined}
              >
                <Icon name="sliders" />
              </Link>
              <HubInfoButton />
              {/* the islands header: the rest (pages, theme, About, Log out) behind the hub's avatar */}
              <MoreMenu project={project} avatar moved={moved} />
            </>
          ) : (
            <>
              <HubInfoButton />
              <MoreMenu project={project} moved={moved} />
            </>
          )}
        </div>
      </div>
    </header>
  );
}

// The header's "…" on phones and tablets (DESIGN.md §3.4): what the desktop header shows as
// separate buttons. Inside a project it also holds the pages the project header has no room for.
// What a narrow header moves here (moved) comes first: This PC, usage and the connection as three
// small boxes, then the vault and the Code view; a dot on "…" says when one of them needs a look.

import { lazy, Suspense, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { useEffectiveSettings } from '../agents/settings';
import { useAuth } from '../auth';
import { openCode } from '../home/OpenChoice';
import { HostSheet, hostSummary, Ring } from '../host/HostPill';
import { levelOf, memPercent, useHost } from '../host/store';
import { useInstall } from '../lib/install';
import { useLayout } from '../lib/layout';
import { memoryPath, navigate } from '../lib/router';
import { setThemePref, useTheme } from '../lib/theme';
import type { Project } from '../lib/types';
import { Bars, ConnSheet } from '../net/ConnChip';
import { netBars, netLevel, netMeasureNow, useNet } from '../net/latency';
import { useEventsConnected, useStoreReady } from '../store';
import { untilShort } from '../usage/format';
import { useHeadlineUsage } from '../usage/headline';
import { usageLevel, usageUi, useUsageOpen } from '../usage/prefs';
import { toggleUsage, USAGE_MACHINE, UsagePopover, useUsageAutoCheck } from '../usage/UsagePill';
import { useVaultStatus } from '../vault/store';
import { AboutHubDialog, useBuildLabel } from './HubInfo';
import { Menu, type MenuEntry } from './Menu';

const VaultWindow = lazy(() => import('../vault/Window').then((m) => ({ default: m.VaultWindow })));

/** What a narrow header has no room for, and shows here instead. */
export type Moved = 'host' | 'usage' | 'conn' | 'vault' | 'code';

/** The connection as the header's chip says it. */
function useConn() {
  const connected = useEventsConnected();
  const ready = useStoreReady();
  const net = useNet();
  const level = connected ? netLevel(net.rtt, net.samples) : 'none';
  const title = !connected ? 'Live updates disconnected — reconnecting' : net.rtt != null ? `Live updates connected · ${net.rtt} ms round trip to the hub` : 'Live updates connected';
  return { connected, ready, net, level, title };
}

/** This PC, usage and the connection, each a box that opens its details. */
function MoreStats({ moved, onOpen }: { moved: Moved[]; onOpen: (what: 'host' | 'conn') => void }) {
  const settings = useEffectiveSettings();
  const host = useHost();
  const usage = useHeadlineUsage(USAGE_MACHINE);
  const conn = useConn();
  const pick = (what: 'host' | 'usage' | 'conn') => (e: MouseEvent<HTMLButtonElement>) => {
    // the menu closes as with Esc, and the details open
    e.currentTarget.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    if (what === 'usage') toggleUsage(USAGE_MACHINE, usage.agent, settings);
    else onOpen(what);
  };
  const top = usage.top;
  const left = untilShort(top?.resetsAt);
  const usageLabel = top ? `${usage.name} ${top.label}: ${top.usedPct}% used${top.resetsText ? `, ${top.resetsText.toLowerCase()}` : ''}` : `${usage.name} usage`;
  const measured = conn.connected && conn.net.rtt != null;
  return (
    <div className="more-stats">
      {moved.includes('host') && host?.supported && (
        <button type="button" role="menuitem" tabIndex={-1} className={`menu-item more-stat lvl-${levelOf(host)}`} aria-label={`${hostSummary(host)}. Open This PC`} title={hostSummary(host)} onClick={pick('host')}>
          <span className="more-stat-k">This PC</span>
          <span className="more-stat-v tabular">
            <Ring pct={host.cpu.percent} />
            {Math.round(host.cpu.percent)}%
          </span>
          <span className="more-stat-d tabular">
            {host.hottest ? `${Math.round(host.hottest.c)}° · ` : ''}RAM {Math.round(memPercent(host))}%
          </span>
        </button>
      )}
      {moved.includes('usage') && !usage.none && (
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          className={`menu-item more-stat is-usage lvl-${top ? usageLevel(top.usedPct) : 'ok'}`}
          data-agent={usage.agent}
          aria-label={`${usageLabel}. Open usage`}
          title={usageLabel}
          onClick={pick('usage')}
        >
          <span className="more-stat-k">{usage.name}</span>
          <span className="more-stat-v tabular">{top ? `${top.usedPct}%` : '—'}</span>
          <span className="more-stat-d tabular">{top ? (left ? `reset ${left}` : top.label) : 'not checked'}</span>
        </button>
      )}
      {moved.includes('conn') && (
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          className={`menu-item more-stat is-conn lvl-${conn.level}`}
          aria-label={`${conn.title}. Open the connection details`}
          title={conn.title}
          onClick={(e) => {
            netMeasureNow();
            pick('conn')(e);
          }}
        >
          <span className="more-stat-k">Connection</span>
          <span className="more-stat-v tabular">
            {measured ? (
              <>
                <Bars n={netBars(conn.net.rtt, conn.level)} />
                {conn.net.rtt}
                <small>ms</small>
              </>
            ) : (
              '—'
            )}
          </span>
          <span className="more-stat-d">{!conn.connected ? (conn.ready ? 'reconnecting' : 'connecting') : conn.level === 'none' ? 'live' : conn.level}</span>
        </button>
      )}
    </div>
  );
}

/** A dot on "…" while something moved into it needs a look: This PC warm or hot, usage nearly used up, the connection poor or lost. */
function MoreDot({ moved }: { moved: Moved[] }) {
  const host = useHost();
  const usage = useHeadlineUsage(USAGE_MACHINE);
  const conn = useConn();
  const why: string[] = [];
  let lvl: 'ok' | 'warn' | 'hot' = 'ok';
  const raise = (l: 'warn' | 'hot', text: string) => {
    why.push(text);
    if (l === 'hot' || lvl === 'ok') lvl = l;
  };
  const hostLvl = moved.includes('host') && host?.supported ? levelOf(host) : 'ok';
  if (hostLvl !== 'ok') raise(hostLvl, `This PC runs ${hostLvl === 'hot' ? 'hot' : 'warm'}`);
  const usageLvl = moved.includes('usage') && usage.top ? usageLevel(usage.top.usedPct) : 'ok';
  if (usageLvl !== 'ok') raise(usageLvl === 'high' ? 'hot' : 'warn', `${usage.name} usage at ${usage.top!.usedPct}%`);
  if (moved.includes('conn') && conn.ready && (!conn.connected || conn.level === 'poor')) raise('hot', conn.connected ? 'Connection to the hub is poor' : 'Reconnecting to the hub');
  if (lvl === 'ok') return null;
  return <span className={`host-dot lvl-${lvl}`} role="img" aria-label={why.join(', ')} />;
}

/** Usage moved into "…": its automatic checks keep running, and its popover hangs from "…". */
function MovedUsage({ anchor }: { anchor: RefObject<HTMLElement | null> }) {
  const open = useUsageOpen();
  const { agent, enabled } = useHeadlineUsage(USAGE_MACHINE);
  useUsageAutoCheck(USAGE_MACHINE, enabled);
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <UsagePopover anchor={anchor} machineId={USAGE_MACHINE} initialAgent={agent} onClose={() => usageUi.set(false)} />
    </Suspense>
  );
}

export function MoreMenu({ project, avatar, moved = [] }: { project?: Project; avatar?: boolean; moved?: Moved[] }) {
  const { me, logout, hub } = useAuth();
  const { theme } = useTheme();
  const { layout } = useLayout();
  const { state: installState, install } = useInstall();
  const vaultUnlocked = useVaultStatus() === 'unlocked';
  const [about, setAbout] = useState(false);
  const [sheet, setSheet] = useState<'host' | 'conn' | 'vault' | null>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  const buildLabel = useBuildLabel();
  const next = theme === 'dark' ? 'light' : 'dark';
  const has = (m: Moved) => moved.includes(m);
  const stats = has('host') || has('usage') || has('conn');
  const code = has('code') && project;

  const items = (): MenuEntry[] => [
    ...(stats ? ([{ type: 'heading', label: 'Status', node: <MoreStats moved={moved} onOpen={setSheet} /> }, 'sep'] as MenuEntry[]) : []),
    ...(has('vault') ? [{ label: 'Credentials', icon: 'key', meta: vaultUnlocked ? 'unlocked' : 'locked', onSelect: () => setSheet('vault') } as MenuEntry] : []),
    ...(code ? [{ label: 'Open in Code view', icon: 'code', onSelect: () => openCode(project) } as MenuEntry] : []),
    ...(has('vault') || code ? (['sep'] as MenuEntry[]) : []),
    ...(project
      ? ([
          { label: 'Projects', icon: 'grid', onSelect: () => navigate('/') },
          { label: 'Memory', icon: 'brain', onSelect: () => navigate(memoryPath(project.id)) },
          { label: 'Machines', icon: 'server', onSelect: () => navigate('/machines') },
          { label: 'Devices', icon: 'phone', onSelect: () => navigate('/devices') },
          'sep',
        ] as MenuEntry[])
      : []),
    // a phone outside a project has Settings in its tab bar
    ...(project || layout !== 'phone' ? [{ label: 'Settings', icon: 'sliders', onSelect: () => navigate('/settings') } as MenuEntry] : []),
    // only while the browser offers it (lib/install.ts): Settings › Install app says the rest
    ...(installState === 'ready' ? [{ label: 'Install app', icon: 'download', onSelect: () => void install() } as MenuEntry] : []),
    { label: `Switch to ${next} mode`, icon: theme === 'dark' ? 'sun' : 'moon', onSelect: () => setThemePref(next) },
    // the build is here on a phone, which has no room for the header's label
    { label: 'About this hub', icon: 'info', meta: buildLabel || undefined, onSelect: () => setAbout(true) },
    'sep',
    me.kind === 'admin'
      ? { label: 'Log out', icon: 'logout', onSelect: () => void logout() }
      : { type: 'heading', label: `Signed in as ${me.deviceName}` },
  ];

  return (
    <>
      <span ref={wrap} className="more-menu-wrap">
        <Menu
          label="More"
          items={items}
          className="more-menu"
          // the islands bar: the hub as a round avatar (its first letter), the same menu
          trigger={avatar ? <span className="nb-avatar" aria-hidden="true">{(me?.kind === 'device' ? me.deviceName : hub?.name || 'N').trim().charAt(0).toUpperCase() || 'N'}</span> : undefined}
          triggerClassName={avatar ? 'nb-avatar-btn' : undefined}
        />
        {moved.length > 0 && <MoreDot moved={moved} />}
      </span>
      {has('usage') && <MovedUsage anchor={wrap} />}
      {about && <AboutHubDialog onClose={() => setAbout(false)} />}
      {sheet === 'host' && <HostSheet onClose={() => setSheet(null)} />}
      {sheet === 'conn' && <ConnSheet onClose={() => setSheet(null)} />}
      {sheet === 'vault' && (
        <Suspense fallback={null}>
          <VaultWindow onClose={() => setSheet(null)} />
        </Suspense>
      )}
    </>
  );
}

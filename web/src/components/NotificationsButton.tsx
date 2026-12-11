// The header's bell (docs/API-agents.md §12): what waits for you, and what happened lately.
//
//   Waiting for you  agents' sudo, credential and database requests: each opens the dialog that
//                    approves it, for as long as it waits (10 minutes), also once its toast or
//                    pill is gone
//   Recent           the last notifications (the hub keeps them in memory until it restarts);
//                    a click shows what one is about, as the toast's Show did
//
// The badge counts the requests that wait; a dot says there are notifications this browser has
// not seen. A phone, or a tablet held upright, opens it as a sheet.

import { useRef, useState } from 'react';
import { showTarget } from '../agents/attention';
import { markSeen, unseen, useNotifications } from '../agents/notifications';
import { reviewWaiting, timeLeft, useWaiting, type WaitingRequest } from '../agents/waiting';
import { usePortrait } from '../host/HostPill';
import { useLayout } from '../lib/layout';
import { Link } from '../lib/router';
import type { Attention } from '../lib/types';
import { useTick, WAITING_ICON } from '../nextcode/WaitingCards';
import { useProjects } from '../store';
import { Icon, type IconName } from './Icon';
import { Modal } from './Modal';
import { Popover } from './Popover';

const KIND_ICON: Record<string, IconName> = {
  needsYou: 'bell',
  credential: 'key',
  database: 'database',
  finished: 'check',
  error: 'alertCircle',
  uptimeDown: 'alertCircle',
  uptimeUp: 'check',
  certExpiring: 'shieldAlert',
  providerBudget: 'gauge',
  providerSpent: 'gauge',
  hostHot: 'cpu',
};
const KIND_TONE: Record<string, string> = { error: 'danger', uptimeDown: 'danger', providerSpent: 'danger', hostHot: 'danger', finished: 'success', uptimeUp: 'success' };

function ago(at: string, now: number): string {
  const m = Math.floor((now - Date.parse(at)) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}

function Panel({ onDone }: { onDone: () => void }) {
  const waiting = useWaiting();
  const n = useNotifications();
  const projects = useProjects();
  const now = useTick(true, 10_000);
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? '';
  const review = (w: WaitingRequest) => {
    reviewWaiting(w);
    onDone();
  };
  const show = (a: Attention) => {
    showTarget(a);
    onDone();
  };
  return (
    <div className="notify-panel">
      {waiting.length > 0 && (
        <section aria-label="Waiting for you">
          <h3 className="notify-title">Waiting for you</h3>
          <ul className="plain notify-list">
            {waiting.map((w) => (
              <li key={w.id}>
                <button type="button" className="notify-row is-waiting" onClick={() => review(w)}>
                  <Icon name={WAITING_ICON[w.kind]} />
                  <span className="notify-text">
                    <span className="notify-head">{w.title}</span>
                    {w.detail && <code className="notify-detail truncate">{w.detail}</code>}
                    <span className="notify-meta">
                      {[projectName(w.projectId), w.where, timeLeft(w.expiresAt, now)].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                  <span className="notify-go">Review</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section aria-label="Recent notifications">
        <h3 className="notify-title">Recent</h3>
        {n.items.length ? (
          <ul className="plain notify-list">
            {n.items.map((a) => (
              <li key={a.id}>
                <button type="button" className={`notify-row ${a.seq > n.seen ? 'is-new' : ''}`} onClick={() => show(a)}>
                  <Icon name={KIND_ICON[a.kind] ?? 'bell'} className={KIND_TONE[a.kind] ? `tone-${KIND_TONE[a.kind]}` : undefined} />
                  <span className="notify-text">
                    <span className="notify-head">{a.title || 'Agent update'}</span>
                    {a.body && <span className="notify-body">{a.body}</span>}
                    <span className="notify-meta">{[projectName(a.projectId), ago(a.at, now)].filter(Boolean).join(' · ')}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="notify-none">Nothing yet. Agents that need you, finish or fail show here.</p>
        )}
      </section>
      <Link to="/settings/notifications" className="notify-settings" onClick={onDone}>
        <Icon name="sliders" />
        Notification settings
      </Link>
    </div>
  );
}

export function NotificationsButton() {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const waiting = useWaiting();
  const n = useNotifications();
  const { layout } = useLayout();
  const upright = usePortrait();
  const sheet = layout === 'phone' || (layout === 'tablet' && upright);
  const count = waiting.length;
  const fresh = unseen(n);
  const close = () => {
    markSeen();
    setOpen(false);
  };
  const label = count ? `Notifications: ${count} waiting for you` : fresh ? `Notifications: ${fresh} new` : 'Notifications';
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={`btn btn-ghost btn-sm btn-icon notify-button ${count ? 'is-waiting' : ''}`}
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <Icon name="bell" />
        {count > 0 ? <span className="notify-badge tabular">{count}</span> : fresh > 0 && <span className="notify-dot" aria-hidden="true" />}
      </button>
      {open &&
        (sheet ? (
          <Modal title="Notifications" icon="bell" onClose={close} size="md" className="notify-sheet">
            <Panel onDone={close} />
          </Modal>
        ) : (
          <Popover anchor={ref} onClose={close} label="Notifications" className="notify-popover" width={400}>
            <Panel onDone={close} />
          </Popover>
        ))}
    </>
  );
}

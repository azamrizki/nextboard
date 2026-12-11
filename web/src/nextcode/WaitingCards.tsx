// The hub's requests of this console that wait for the owner (agents/waiting.ts): a sudo command,
// a credential, a database write. They show in the chat as well as in the pill and the header's
// bell, so one missed there can still be approved here while it waits.

import { useEffect, useState } from 'react';
import { Button } from '../components/Button';
import { Icon, type IconName } from '../components/Icon';
import { denyWaiting, reviewWaiting, timeLeft, useWaiting, type WaitingRequest } from '../agents/waiting';

export const WAITING_ICON: Record<WaitingRequest['kind'], IconName> = { sudo: 'shield', credential: 'key', database: 'database' };

/** A clock that ticks every few seconds while something waits. */
export function useTick(on: boolean, ms = 5000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [on, ms]);
  return now;
}

export function WaitingCards({ sessionId, stacked }: { sessionId: string; stacked: boolean }) {
  const list = useWaiting(sessionId);
  const now = useTick(list.length > 0);
  return (
    <>
      {list.map((w) => (
        <WaitingCard key={w.id} w={w} now={now} stacked={stacked} />
      ))}
    </>
  );
}

function WaitingCard({ w, now, stacked }: { w: WaitingRequest; now: number; stacked: boolean }) {
  const [busy, setBusy] = useState(false);
  const deny = async () => {
    setBusy(true);
    if (!(await denyWaiting(w))) setBusy(false);
  };
  return (
    <div className="nc-ask nc-ask-hub" role="group" aria-label={w.title}>
      <div className="nc-ask-head">
        <Icon name={WAITING_ICON[w.kind]} />
        <span className="nc-ask-title">{w.title}</span>
        <span className="nc-ask-why truncate" title={w.where}>
          {w.where} · {timeLeft(w.expiresAt, now)}
        </span>
      </div>
      {w.why && <p className="nc-ask-about">{w.why}</p>}
      {w.detail && <pre className="nc-cmd">{w.detail}</pre>}
      <div className={`nc-ask-opts ${stacked ? 'is-stacked' : ''}`}>
        <Button size="sm" variant="primary" disabled={busy} onClick={() => reviewWaiting(w)}>
          Review and allow…
        </Button>
        <span className="spacer" />
        <Button size="sm" variant="danger-ghost" loading={busy} onClick={() => void deny()}>
          Deny
        </Button>
      </div>
    </div>
  );
}

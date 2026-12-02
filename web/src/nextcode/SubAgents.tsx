// The chat's sub-agents as they work (mockups/nextcode-subagents, DESIGN.md §3.20): a row per
// sub-agent in its card (state, task, tools, time, what it does now), the count on the group's
// card, a tray over the composer that stays in sight while the cards scroll away (a pill in a
// board card or on a phone), and a badge in the toolbar.

import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Icon, type IconName } from '../components/Icon';
import { Popover } from '../components/Popover';
import { toolIcon } from './tools';
import { countStates, STATE_LABEL, workedFor, type SubAgentInfo, type SubAgentState } from './subagents';
import type { Request } from './types';

/** The chat's open requests, for a sub-agent's "needs you". */
export const ChatRequests = createContext<Request[]>([]);

/** A sub-agent asked to come into sight (the tray): its card opens and scrolls to it. */
export const SubAgentFocus = createContext<{ id: string; n: number; focus: (id: string) => void }>({ id: '', n: 0, focus: () => {} });

/** Ticks every second while `on`: the time a sub-agent works. */
export function useTick(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [on]);
  return now;
}

export function SaMark({ state }: { state: SubAgentState }) {
  if (state === 'working') return <span className="spinner nc-sa-spin" aria-hidden="true" />;
  if (state === 'needs') return <span className="nc-sa-dot is-needs" aria-hidden="true" />;
  return <Icon name={state === 'done' ? 'check' : 'close'} className={`nc-sa-icon is-${state}`} />;
}

const nowIcon = (a: SubAgentInfo): IconName | null => (a.state === 'needs' ? 'alertCircle' : a.nowTool ? toolIcon(a.nowTool) : null);

/** A sub-agent's head in its card: a button that opens its work. */
export function SubAgentHead({ info, open, onToggle, now }: { info: SubAgentInfo; open: boolean; onToggle: () => void; now: number }) {
  const icon = nowIcon(info);
  return (
    <button type="button" className={`nc-sa-head is-${info.state}`} aria-expanded={open} onClick={onToggle}>
      <span className="nc-sa-mark">
        <SaMark state={info.state} />
      </span>
      <span className="nc-sa-name">
        <b>{info.name}</b>
        <span className={`nc-sa-tag is-${info.state}`}>{STATE_LABEL[info.state]}</span>
      </span>
      <span className="nc-sa-meta">
        {info.tools} {info.tools === 1 ? 'tool' : 'tools'} · <span className="tabular">{workedFor(info, now)}</span>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} className="nc-chev" />
      </span>
      <span className="nc-sa-now">
        {icon && <Icon name={icon} />}
        <span className="truncate">{info.now}</span>
      </span>
    </button>
  );
}

/** The counts on the card of NextCode's agent tool: done, working, needs you; and a bar of how many are done. */
export function SubAgentsSummary({ list, now, start }: { list: SubAgentInfo[]; now: number; start: number }) {
  if (!list.length) return null;
  const c = countStates(list);
  const working = c.working + c.needs > 0;
  const end = working ? now : Math.max(...list.map((a) => a.end ?? a.start));
  const finished = c.done + c.failed + c.stopped;
  return (
    <span className="nc-sa-sum">
      {c.done > 0 && <span className="is-done">{c.done} done</span>}
      {c.working > 0 && <span className="is-working">{c.working} working</span>}
      {c.needs > 0 && <span className="is-needs">{c.needs} need{c.needs === 1 ? 's' : ''} you</span>}
      {c.failed + c.stopped > 0 && <span className="is-failed">{c.failed + c.stopped} stopped</span>}
      <span className="tabular">{workedFor({ start, end } as SubAgentInfo, end)}</span>
      <span className="nc-sa-bar" aria-hidden="true">
        <i style={{ width: `${(finished / list.length) * 100}%` }} />
      </span>
    </span>
  );
}

function Chip({ a, now, onPick }: { a: SubAgentInfo; now: number; onPick: (id: string) => void }) {
  return (
    <button type="button" className={`nc-sa-chip is-${a.state}`} title={`${a.name}: ${a.now}`} onClick={() => onPick(a.id)}>
      <span className="nc-sa-chip-l1">
        <SaMark state={a.state} />
        <b className="truncate">{a.name}</b>
        <span className="tabular">{workedFor(a, now)}</span>
      </span>
      <span className="nc-sa-chip-l2 truncate">{a.state === 'needs' ? 'needs you' : a.state === 'working' ? a.now : STATE_LABEL[a.state]}</span>
    </button>
  );
}

const FOLD_KEY = 'nb.nc.subagents.folded';

/**
 * Over the composer while sub-agents work: a chip each (the tab), or a pill that lists them
 * (a board card, a phone). It stays a few seconds after the last one ends, then goes.
 */
export function SubAgentTray({ list, now, wide }: { list: SubAgentInfo[]; now: number; wide: boolean }) {
  const { focus } = useContext(SubAgentFocus);
  const c = countStates(list);
  const active = c.working + c.needs > 0;
  const [shown, setShown] = useState(active);
  const [folded, setFolded] = useState(() => localStorage.getItem(FOLD_KEY) === '1');
  const [open, setOpen] = useState(false);
  const pill = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (active) {
      setShown(true);
      return;
    }
    const t = window.setTimeout(() => setShown(false), 4000);
    return () => window.clearTimeout(t);
  }, [active]);
  if (!shown || !list.length) return null;
  const head = `${c.working + c.needs} of ${list.length} running`;
  const pick = (id: string) => {
    setOpen(false);
    focus(id);
  };
  if (!wide) {
    return (
      <div className="nc-sa-pillrow">
        <button ref={pill} type="button" className={`nc-sa-pill ${c.needs ? 'is-needs' : ''}`} aria-expanded={open} onClick={() => setOpen(!open)}>
          {active ? <span className="spinner nc-sa-spin" aria-hidden="true" /> : <Icon name="check" className="nc-sa-icon is-done" />}
          <span>
            {list.length} sub-agent{list.length === 1 ? '' : 's'}
            {c.needs ? ` · ${c.needs} need${c.needs === 1 ? 's' : ''} you` : active ? '' : ' · done'}
          </span>
          <Icon name={open ? 'chevronUp' : 'chevronDown'} />
        </button>
        {open && (
          <Popover anchor={pill} onClose={() => setOpen(false)} label="Sub-agents" placement="above" align="start" className="nc-sa-pop" width={300}>
            <div className="nc-sa-pophead">
              <b>Sub-agents</b>
              <span>{head}</span>
            </div>
            {list.map((a) => (
              <Chip key={a.id} a={a} now={now} onPick={pick} />
            ))}
          </Popover>
        )}
      </div>
    );
  }
  return (
    <div className={`nc-sa-tray ${folded ? 'is-folded' : ''}`} role="region" aria-label="Sub-agents">
      <div className="nc-sa-tray-head">
        <Icon name="users" />
        <b>Sub-agents</b>
        <span className="nc-quiet">{head}</span>
        <button
          type="button"
          className="nc-tact"
          aria-label={folded ? 'Show the sub-agents' : 'Fold the sub-agents'}
          title={folded ? 'Show the sub-agents' : 'Fold the sub-agents'}
          aria-expanded={!folded}
          onClick={() => {
            localStorage.setItem(FOLD_KEY, folded ? '0' : '1');
            setFolded(!folded);
          }}
        >
          <Icon name={folded ? 'chevronUp' : 'chevronDown'} />
        </button>
      </div>
      {!folded && (
        <div className="nc-sa-chips">
          {list.map((a) => (
            <Chip key={a.id} a={a} now={now} onPick={pick} />
          ))}
        </div>
      )}
    </div>
  );
}

/** "3 sub-agents working", a dot each: in the toolbar while they work. */
export function SubAgentBadge({ list, compact = false }: { list: SubAgentInfo[]; compact?: boolean }) {
  const c = countStates(list);
  const running = c.working + c.needs;
  if (!running) return null;
  return (
    <span className={`nc-sa-badge ${c.needs ? 'is-needs' : ''}`} title={`${running} sub-agent${running === 1 ? '' : 's'} working${c.needs ? `, ${c.needs} need${c.needs === 1 ? 's' : ''} you` : ''}`}>
      <span className="nc-sa-dots" aria-hidden="true">
        {list.map((a) => (
          <i key={a.id} className={`is-${a.state}`} />
        ))}
      </span>
      {compact ? running : `${running} sub-agent${running === 1 ? '' : 's'} working`}
    </span>
  );
}

// All Commits in the Git tab: Graph | Description | Author | Date | SHA, as in Fork. The lanes are
// the history graph's (commitGraph.ts: a branch keeps its colour while it runs), branches and tags
// stand on their commit (local ones in the lane's colour, remote ones with a cloud, tags yellow),
// a commit no remote has yet is hollow, and "Uncommitted changes" leads while there are some. It
// reads a page at a time and the next as the list scrolls near its end; the search box's filter
// goes to the hub (/log q, author, sha, path, pickaxe). ↑ and ↓ move the selection.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { errorMessage } from '../../api';
import { useContextMenu } from '../../lib/contextmenu';
import { formatDateTime } from '../../lib/format';
import { gitApi, logFilterQuery, type GitLogFilter } from '../../studio/api';
import { GraphCell, lanesFit, RefPills, shortWhen } from '../../studio/code/CommitGraph';
import { layoutGraph } from '../../studio/code/commitGraph';
import type { GitCommit, GitTarget } from '../../studio/types';
import type { GitActions } from './actions';
import { hasFilter, initial, nameColor } from './model';

/** A page of the list: the hub gives up to 1000 at once. */
const PAGE = 300;
const MAX_COMMITS = 10_000;
const ROW_H = 26;
const GUTTER = 200;
const RELOAD_MS = 400;

const fingerprint = (list: GitCommit[]) => list.map((c) => `${c.hash}:${c.pushed ? 1 : 0}:${(c.refs ?? []).map((r) => `${r.kind}/${r.name}`).join()}`).join('\n');

/** The commits of the repository, a page at a time, kept fresh as the repository moves. */
export function useCommitLog(target: GitTarget, version: number, filter: GitLogFilter) {
  const [items, setItems] = useState<GitCommit[] | null>(null);
  const [wanted, setWanted] = useState(PAGE);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [end, setEnd] = useState(false);
  const turn = useRef(0);
  const print = useRef('');
  const scope = `${target.pid}|${target.repo}|${logFilterQuery(filter)}`;
  const lastScope = useRef(scope);

  useEffect(() => {
    // a read still under way for an older scope or page count is not this one's
    const me = ++turn.current;
    const fresh = lastScope.current !== scope;
    if (fresh) {
      lastScope.current = scope;
      print.current = '';
      setItems(null);
      if (wanted !== PAGE) {
        setWanted(PAGE);
        return;
      }
    }
    setLoading(true);
    const timer = window.setTimeout(
      () => {
        const load = async () => {
          const out: GitCommit[] = [];
          let done = false;
          for (let skip = 0; skip < wanted; skip += 1000) {
            const limit = Math.min(1000, wanted - skip);
            const page = await gitApi.graph(target, { all: true, skip, limit, ...filter });
            out.push(...page);
            if (page.length < limit) {
              done = true;
              break;
            }
          }
          return { out, done };
        };
        load()
          .then(({ out, done }) => {
            if (me !== turn.current) return;
            setError('');
            setEnd(done || out.length >= MAX_COMMITS);
            const p = fingerprint(out);
            if (p !== print.current) {
              print.current = p;
              setItems(out);
            }
          })
          .catch((err) => {
            if (me !== turn.current) return;
            setError(errorMessage(err));
            setItems((cur) => cur ?? []);
          })
          .finally(() => me === turn.current && setLoading(false));
      },
      items === null ? 0 : RELOAD_MS,
    );
    return () => window.clearTimeout(timer);
    // the filter is in scope; items only says whether this is the first read
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, version, wanted]);

  return {
    items,
    error,
    loading,
    more: !end && !loading && !!items && items.length >= wanted,
    loadMore: () => setWanted((n) => Math.min(MAX_COMMITS, n + PAGE)),
  };
}

export type CommitLog = ReturnType<typeof useCommitLog>;

function Avatar({ name }: { name: string }) {
  return (
    <span className="gt-avatar" style={{ background: `var(--wb-lane-${nameColor(name)})` }} aria-hidden="true">
      {initial(name)}
    </span>
  );
}

export function CommitTable({
  log,
  filter,
  uncommitted,
  selected,
  actions,
  compact,
  onSelect,
  onOpen,
  onChanges,
}: {
  log: CommitLog;
  filter: GitLogFilter;
  uncommitted: number;
  selected: string;
  actions: GitActions;
  /** Two lines a commit (a phone): the subject, then who, when and the SHA. */
  compact?: boolean;
  onSelect: (c: GitCommit) => void;
  /** Enter or a tap on a phone: the commit's details in full. */
  onOpen?: (c: GitCommit) => void;
  onChanges: () => void;
}) {
  const items = useMemo(() => log.items ?? [], [log.items]);
  const graph = useMemo(() => layoutGraph(items), [items]);
  const { step, width } = lanesFit(graph.lanes, compact ? 48 : GUTTER);
  const rowH = compact ? 48 : ROW_H;
  const list = useRef<HTMLDivElement>(null);
  const filtered = hasFilter(filter);
  const columns = compact ? undefined : `${Math.max(width, 56)}px minmax(0, 1fr) minmax(90px, 160px) 96px 76px`;

  useContextMenu(list, (req) => {
    const hash = req.target.closest<HTMLElement>('[data-hash]')?.dataset.hash;
    const c = hash && items.find((x) => x.hash === hash);
    return c ? { label: `Commit ${c.short}`, items: actions.commitMenu(c) } : null;
  });

  // the next page as the end comes into sight
  const onScroll = () => {
    const el = list.current;
    if (el && log.more && el.scrollTop + el.clientHeight > el.scrollHeight - rowH * 20) log.loadMore();
  };

  // the selected row stays in sight when the keys move it
  useEffect(() => {
    const row = list.current?.querySelector<HTMLElement>(`[data-hash="${selected}"]`);
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [selected]);

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
    const i = items.findIndex((c) => c.hash === selected);
    if (e.key === 'Enter') {
      if (i >= 0) onOpen?.(items[i]);
      return;
    }
    e.preventDefault();
    const next = e.key === 'ArrowDown' ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1);
    if (items[next]) onSelect(items[next]);
  };

  return (
    <div className={`gt-commits ${compact ? 'is-compact' : ''}`} ref={list} role="grid" aria-label="Commits" aria-rowcount={items.length} tabIndex={0} onKeyDown={onKey} onScroll={onScroll}>
      {!compact && (
        <div className="gt-crow gt-chead" role="row" style={{ gridTemplateColumns: columns }}>
          <span role="columnheader">Graph</span>
          <span role="columnheader">Description</span>
          <span role="columnheader">Author</span>
          <span role="columnheader">Date</span>
          <span role="columnheader">SHA</span>
        </div>
      )}
      {uncommitted > 0 && !filtered && (
        <div className="gt-crow is-uncommitted" role="row" style={{ gridTemplateColumns: columns, height: compact ? 44 : ROW_H }} onClick={onChanges}>
          <span role="gridcell" className="gt-cgraph">
            <svg width={Math.max(width, 18)} height={ROW_H} aria-hidden="true">
              <circle cx={9} cy={ROW_H / 2} r={4} className="gt-wip-dot" />
            </svg>
          </span>
          <span role="gridcell" className="gt-cdesc">
            <em>Uncommitted changes ({uncommitted})</em>
            {compact && <span className="gt-csub text-3">Tap to stage and commit</span>}
          </span>
        </div>
      )}
      {log.items === null && !log.error && <div className="gt-msg">Loading commits…</div>}
      {log.error && (
        <div className="gt-msg" role="alert">
          {log.error}
        </div>
      )}
      {log.items && !items.length && !log.error && <div className="gt-msg">{filtered ? 'No commit matches.' : 'No commits yet.'}</div>}
      {items.map((c, i) => {
        const row = graph.rows[i];
        const head = !!c.refs?.some((r) => r.kind === 'head');
        const when = formatDateTime(c.at);
        const on = c.hash === selected;
        return (
          <div
            key={c.hash}
            role="row"
            aria-selected={on}
            data-hash={c.hash}
            className={`gt-crow ${on ? 'is-selected' : ''} ${c.pushed ? '' : 'is-unpushed'}`}
            style={{ gridTemplateColumns: columns, height: rowH }}
            title={`${c.subject}\n${c.short} · ${c.author} · ${when}${c.pushed ? '' : '\nNot on any remote yet'}`}
            onClick={() => (compact && onOpen ? onOpen(c) : onSelect(c))}
            onDoubleClick={() => onOpen?.(c)}
          >
            <span role="gridcell" className="gt-cgraph">
              <GraphCell row={row} step={step} width={width} pushed={c.pushed} head={head} merge={(c.parents?.length ?? 0) > 1} height={rowH} />
            </span>
            <span role="gridcell" className="gt-cdesc">
              {compact ? (
                <>
                  <span className="truncate gt-csubject">{c.subject}</span>
                  <span className="gt-csub">
                    <RefPills refs={c.refs} color={row.color} max={1} />
                    <span className="truncate text-3">
                      {c.author} · {shortWhen(c.at)} · <span className="mono">{c.short}</span>
                    </span>
                  </span>
                </>
              ) : (
                <>
                  <RefPills refs={c.refs} color={row.color} max={3} />
                  <span className="truncate gt-csubject">{c.subject}</span>
                  {!c.pushed && <span className="gt-unpushed" title="Not on any remote yet" aria-label="Not pushed" />}
                </>
              )}
            </span>
            {!compact && (
              <>
                <span role="gridcell" className="gt-cauthor" title={c.author}>
                  <Avatar name={c.author} />
                  <span className="truncate">{c.author}</span>
                </span>
                <time role="gridcell" className="tabular text-3 truncate" dateTime={c.at} title={when}>
                  {shortWhen(c.at)}
                </time>
                <span role="gridcell" className="mono text-3">
                  {c.short}
                </span>
              </>
            )}
          </div>
        );
      })}
      {log.more && (
        <button type="button" className="gt-more" onClick={log.loadMore}>
          Load more
        </button>
      )}
    </div>
  );
}

export { Avatar };

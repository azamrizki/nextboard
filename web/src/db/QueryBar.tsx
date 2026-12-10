// What a table page ran, under the table: the query with the filters' values written in, to read
// and copy, and how it went. Open or closed is kept in this browser.

import { useEffect, useState } from 'react';
import { Button } from '../components/Button';
import { Icon } from '../components/Icon';
import { toast } from '../components/Toast';
import { copyText } from './clip';
import { formatSQL, loadFormatOpts } from './sqlFormat';
import type { RowsPage } from './types';

const KEY = 'nb.db.query.open';

function loadOpen(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

async function copy(text: string, what: string) {
  if (await copyText(text)) toast.success(`${what} copied`);
  else toast.error('The browser would not copy');
}

export function QueryBar({ page, driver }: { page: RowsPage; driver: string }) {
  const [open, setOpen] = useState(loadOpen);
  const [pretty, setPretty] = useState<string | null>(null);
  const sql = page.shown || page.sql;

  useEffect(() => {
    if (!open) return;
    let live = true;
    setPretty(null);
    formatSQL(sql, driver, loadFormatOpts())
      .then((t) => live && setPretty(t))
      .catch(() => live && setPretty(sql));
    return () => {
      live = false;
    };
  }, [open, sql, driver]);

  const toggle = () => {
    setOpen(!open);
    try {
      localStorage.setItem(KEY, open ? '0' : '1');
    } catch {
      /* storage blocked: it stays as it is in this page */
    }
  };

  const at = page.at ? new Date(page.at) : null;
  const rows = `${page.rows.length.toLocaleString()} row${page.rows.length === 1 ? '' : 's'}`;
  return (
    <section className={`db-query ${open ? 'is-open' : ''}`} aria-label="Executed query">
      <div className="db-query-head">
        <button type="button" className="db-query-toggle" aria-expanded={open} onClick={toggle}>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} />
          Executed query
        </button>
        {!open && (
          <code className="db-query-line mono" title={sql}>
            {sql}
          </code>
        )}
        {open && <span className="db-spacer" />}
        <span className="db-query-meta tabular">
          {page.ms} ms · {rows}
          {at && ` · ${at.toLocaleTimeString()}`}
        </span>
        <Button size="sm" variant="ghost" icon="copy" onClick={() => void copy(open && pretty ? pretty : sql, 'Query')}>
          Copy
        </Button>
      </div>
      {open && (
        <div className="db-query-body">
          <pre className="db-query-sql mono">{pretty ?? sql}</pre>
          <dl className="db-query-facts">
            <dt>Executed</dt>
            <dd>{at ? at.toLocaleString() : '—'}</dd>
            <dt>Took</dt>
            <dd className="tabular">{page.ms} ms</dd>
            <dt>Returned</dt>
            <dd className="tabular">{rows}</dd>
            <dt>Rows in all</dt>
            <dd className="tabular">{page.total >= 0 ? page.total.toLocaleString() : 'not counted in time'}</dd>
            {page.countSql && (
              <>
                <dt>Count</dt>
                <dd className="db-query-count">
                  <code className="mono">{page.countSql}</code>
                  <Button size="sm" variant="ghost" iconOnly icon="copy" aria-label="Copy the count query" title="Copy the count query" onClick={() => void copy(page.countSql!, 'Count query')} />
                </dd>
              </>
            )}
            <dt>Ran as</dt>
            <dd>a read-only transaction; the filters’ values went as parameters, written in here to copy</dd>
          </dl>
        </div>
      )}
    </section>
  );
}

// A foreign key's lookup (mockup db-table-editor, section 2): the rows of the table it points to,
// found by their key or by a column that names them (name, title, email…), so a cell takes the key
// of a row picked by its name. Which column names the rows is guessed, or chosen by the owner and
// kept per referenced table in this browser.

import { useEffect, useMemo, useState } from 'react';
import { errorMessage } from '../api';
import { dbApi } from './api';
import { cellText } from './DataGrid';
import type { Cell, Column, ForeignKey, TableInfo } from './types';

export interface FkOption {
  value: string;
  label: string;
}

export interface FkSource {
  /** the table pointed to */
  table: string;
  /** its column the key matches */
  refColumn: string;
  /** the column that names its rows (null: none) */
  display: string | null;
  /** columns it can show, for the owner's choice */
  columns: string[];
  /** whether display is the owner's choice, not the guess */
  chosen: boolean;
  setDisplay: (column: string | null | undefined) => void;
  search: (text: string) => Promise<FkOption[]>;
  /** a key's row's name, '' when unknown */
  label: (value: string) => Promise<string>;
}

const NAMES = ['name', 'title', 'label', 'full_name', 'fullname', 'display_name', 'username', 'user_name', 'email', 'code', 'slug', 'description'];

/** The column that names a table's rows: a known name, else its first short text column. */
export function guessDisplay(info: Pick<TableInfo, 'columns' | 'primaryKey'>): string | null {
  const cols = info.columns ?? [];
  const keys = new Set(info.primaryKey ?? []);
  for (const n of NAMES) {
    const c = cols.find((x) => x.name.toLowerCase() === n);
    if (c) return c.name;
  }
  for (const n of NAMES) {
    const c = cols.find((x) => x.name.toLowerCase().endsWith(`_${n}`) || x.name.toLowerCase().startsWith(`${n}_`));
    if (c && isText(c)) return c.name;
  }
  return cols.find((c) => !keys.has(c.name) && isText(c) && !/pass|token|secret|hash/i.test(c.name))?.name ?? null;
}

// a short text: varchar, char, citext, and PostgreSQL's text (names are often text there)
const isText = (c: Column) => /char|citext/i.test(c.type) || /^text$/i.test(c.type.trim());

const STORE = (connId: string) => `nb.db.fkshow.${connId}`;

function readChoices(connId: string): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(STORE(connId)) ?? '{}') as Record<string, string>;
  } catch {
    return {};
  }
}

/** The lookups of a table's foreign keys, by the column that holds the key. */
export function useFkSources(connId: string, database: string, schema: string, fks: ForeignKey[]): Map<string, FkSource> {
  const [infos, setInfos] = useState<Record<string, TableInfo | null>>({});
  const [choices, setChoices] = useState<Record<string, string>>(() => readChoices(connId));
  // one column's keys only: a key of several columns is not picked from a list
  const single = useMemo(() => fks.filter((f) => f.columns.length === 1), [fks]);
  const refs = useMemo(() => [...new Set(single.map((f) => `${f.refSchema || schema}\u0000${f.refTable}`))], [single, schema]);

  useEffect(() => {
    let live = true;
    for (const r of refs) {
      if (r in infos) continue;
      const [s, t] = r.split('\u0000');
      setInfos((m) => ({ ...m, [r]: null }));
      dbApi
        .table(connId, s, t, database)
        .then((info) => live && setInfos((m) => ({ ...m, [r]: info })))
        .catch(() => undefined);
    }
    return () => {
      live = false;
    };
    // infos is read to skip the loaded ones
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, database, refs]);

  return useMemo(() => {
    const out = new Map<string, FkSource>();
    for (const fk of single) {
      const refSchema = fk.refSchema || schema;
      const r = `${refSchema}\u0000${fk.refTable}`;
      const info = infos[r];
      const choiceKey = `${database}|${refSchema}.${fk.refTable}`;
      const refColumn = fk.refColumns[0];
      const guess = info ? guessDisplay(info) : null;
      const chosen = choiceKey in choices;
      const display = chosen ? choices[choiceKey] || null : guess;
      const columns = (info?.columns ?? []).map((c) => c.name).filter((n) => n !== refColumn);
      const labels = new Map<string, string>();
      const rows = async (filters: { column: string; op: string; value?: string }[], limit: number) => {
        const page = await dbApi.rows(connId, { ...(database ? { database } : {}), schema: refSchema, table: fk.refTable, filters, sort: display ? [{ column: display }] : [{ column: refColumn }], offset: 0, limit });
        const ki = page.columns.findIndex((c) => c.name === refColumn);
        const di = display ? page.columns.findIndex((c) => c.name === display) : -1;
        return page.rows.map((row: Cell[]) => {
          const value = cellText(row[ki]);
          const label = di >= 0 && row[di] !== null ? cellText(row[di]) : '';
          labels.set(value, label);
          return { value, label };
        });
      };
      out.set(fk.columns[0], {
        table: fk.refTable,
        refColumn,
        display,
        columns,
        chosen,
        setDisplay: (column) => {
          const next = { ...readChoices(connId) };
          if (column === undefined) delete next[choiceKey];
          else next[choiceKey] = column ?? '';
          localStorage.setItem(STORE(connId), JSON.stringify(next));
          setChoices(next);
        },
        search: async (text) => {
          const t = text.trim();
          try {
            const found: FkOption[] = [];
            if (t && /^[\w-]+$/.test(t)) found.push(...(await rows([{ column: refColumn, op: '=', value: t }], 1)));
            if (display && t) found.push(...(await rows([{ column: display, op: 'contains', value: t }], 20)));
            if (!t) found.push(...(await rows([], 20)));
            const seen = new Set<string>();
            return found.filter((o) => !seen.has(o.value) && (seen.add(o.value), true));
          } catch (e) {
            throw new Error(errorMessage(e));
          }
        },
        label: async (value) => {
          if (!display || value === '') return '';
          if (labels.has(value)) return labels.get(value)!;
          try {
            const [o] = await rows([{ column: refColumn, op: '=', value }], 1);
            return o?.label ?? '';
          } catch {
            return '';
          }
        },
      });
    }
    return out;
  }, [single, infos, choices, connId, database, schema]);
}

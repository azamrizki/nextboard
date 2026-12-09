// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { defaultFormatOpts, formatLanguage, formatSQL, keepFormatOpts, loadFormatOpts } from './sqlFormat';

const opts = defaultFormatOpts;

describe('formatLanguage', () => {
  it('maps drivers to sql-formatter dialects', () => {
    expect(formatLanguage('mysql')).toBe('mysql');
    expect(formatLanguage('mariadb')).toBe('mariadb');
    expect(formatLanguage('postgres')).toBe('postgresql');
    expect(formatLanguage('sqlite')).toBe('sqlite');
    expect(formatLanguage('redis')).toBe('sql');
  });
});

describe('formatSQL', () => {
  it('uppercases keywords and indents', async () => {
    const got = await formatSQL('select o.id, u.name from orders o join users u on u.id = o.user_id where o.total > 100 order by o.id desc limit 50', 'mysql', opts);
    expect(got).toBe(['SELECT', '  o.id,', '  u.name', 'FROM', '  orders o', '  JOIN users u ON u.id = o.user_id', 'WHERE', '  o.total > 100', 'ORDER BY', '  o.id DESC', 'LIMIT', '  50'].join('\n'));
  });

  it('keeps keyword case and indents by 4 when asked', async () => {
    const got = await formatSQL('select a from t', 'postgres', { upper: false, indent: 4 });
    expect(got).toBe('select\n    a\nfrom\n    t');
  });

  it('leaves strings and comments as they are', async () => {
    const got = await formatSQL("-- keep  this   comment\nselect 'a  b' as x, /* also  this */ \"Mixed  Col\" from t", 'postgres', opts);
    expect(got).toContain('-- keep  this   comment');
    expect(got).toContain("'a  b'");
    expect(got).toContain('/* also  this */');
    expect(got).toContain('"Mixed  Col"');
  });

  it('keeps MySQL backticks', async () => {
    const got = await formatSQL('select `order id` from `my table` where `x`=1', 'mysql', opts);
    expect(got).toContain('`order id`');
    expect(got).toContain('`my table`');
    expect(got).toContain('`x` = 1');
  });

  it('keeps PostgreSQL casts, parameters and dollar quotes', async () => {
    const got = await formatSQL("select id::text, '1'::int from t where a = $1 and b = $2", 'postgres', opts);
    expect(got).toContain('id::TEXT');
    expect(got).toContain("'1'::INT");
    expect(got).toContain('a = $1');
    expect(got).toContain('b = $2');
    const fn = await formatSQL('select $$ keep  me $$ as s', 'postgres', opts);
    expect(fn).toContain('$$ keep  me $$');
  });

  it('formats SQLite and unknown drivers', async () => {
    expect(await formatSQL('select a from t', 'sqlite', opts)).toBe('SELECT\n  a\nFROM\n  t');
    expect(await formatSQL('select a from t', 'other', opts)).toBe('SELECT\n  a\nFROM\n  t');
  });

  it('throws on SQL it cannot parse', async () => {
    await expect(formatSQL("select 'unclosed from t", 'mysql', opts)).rejects.toThrow();
  });
});

describe('format options', () => {
  afterEach(() => localStorage.removeItem('nb.db.format'));

  it('defaults, keeps and reads back', () => {
    expect(loadFormatOpts()).toEqual({ upper: true, indent: 2 });
    keepFormatOpts({ upper: false, indent: 4 });
    expect(JSON.parse(localStorage.getItem('nb.db.format')!)).toEqual({ upper: false, indent: 4 });
    expect(loadFormatOpts()).toEqual({ upper: false, indent: 4 });
    localStorage.setItem('nb.db.format', 'not json');
    expect(loadFormatOpts()).toEqual({ upper: true, indent: 2 });
  });
});

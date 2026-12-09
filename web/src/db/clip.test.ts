import { describe, expect, it } from 'vitest';
import type { ColumnSpec } from './cellType';
import { DEFAULT_COPY, formatCopy, headerMatch, parseClip, pasteValue, quickCopy, type CopyOptions, type CopySource } from './clip';
import { numText } from './DataGrid';

const int: ColumnSpec = { kind: 'int', type: 'bigint', nullable: false, min: -9223372036854775808n, max: 9223372036854775807n };
const dec: ColumnSpec = { kind: 'decimal', type: 'decimal(12,2)', nullable: true, precision: 12, scale: 2 };
const flt: ColumnSpec = { kind: 'float', type: 'double', nullable: true };
const txt: ColumnSpec = { kind: 'text', type: 'varchar(20)', nullable: true, maxLen: 20 };
const txtNN: ColumnSpec = { kind: 'text', type: 'varchar(20)', nullable: false, maxLen: 20 };
const status: ColumnSpec = { kind: 'enum', type: "enum('pending','paid','refunded','failed')", nullable: false, values: ['pending', 'paid', 'refunded', 'failed'] };
const boolMy: ColumnSpec = { kind: 'bool', type: 'tinyint(1)', nullable: false, numBool: true };
const boolPg: ColumnSpec = { kind: 'bool', type: 'boolean', nullable: true };
const json: ColumnSpec = { kind: 'json', type: 'json', nullable: true };
const date: ColumnSpec = { kind: 'date', type: 'date', nullable: true };
const bin: ColumnSpec = { kind: 'readonly', type: 'blob', nullable: true, reason: 'binary data' };

const opts = (o: Partial<CopyOptions>): CopyOptions => ({ ...DEFAULT_COPY, ...o });

const orders: CopySource = {
  driver: 'mysql',
  schema: 'shop',
  table: 'orders',
  columns: [
    { name: 'id', spec: int },
    { name: 'status', spec: status },
    { name: 'total', spec: dec },
    { name: 'note', spec: txt },
  ],
  rows: [
    [1040, 'paid', '1120000.00', 'it\'s "fine"'],
    [1039, 'refunded', '45000.00', null],
  ],
  numbers: [7, 8],
  keys: [{ id: 1040 }, { id: 1039 }],
};

describe('formatCopy: tsv and csv', () => {
  it('writes a header, tabs and NULL', () => {
    expect(formatCopy(orders, opts({ format: 'tsv' }))).toBe(
      ['id\tstatus\ttotal\tnote', '1040\tpaid\t1120000.00\t"it\'s ""fine"""', '1039\trefunded\t45000.00\tNULL'].join('\n'),
    );
  });
  it('leaves the header out and numbers the rows', () => {
    expect(formatCopy(orders, opts({ format: 'tsv', header: false, rowNumbers: true, nullText: '' }))).toBe(
      ['7\t1040\tpaid\t1120000.00\t"it\'s ""fine"""', '8\t1039\trefunded\t45000.00\t'].join('\n'),
    );
    expect(formatCopy(orders, opts({ format: 'csv', rowNumbers: true })).split('\n')[0]).toBe('#,id,status,total,note');
  });
  it('quotes commas, line breaks and quotes in csv', () => {
    const src: CopySource = { ...orders, columns: [{ name: 'a,b', spec: txt }, { name: 'c', spec: txt }], rows: [['x,y', 'one\ntwo'], ['tab\there', 'cr\rx']] };
    expect(formatCopy(src, opts({ format: 'csv' }))).toBe(['"a,b",c', '"x,y","one\ntwo"', 'tab\there,"cr\rx"'].join('\n'));
    expect(formatCopy(src, opts({ format: 'tsv', header: false }))).toBe(['x,y\t"one\ntwo"', '"tab\there"\t"cr\rx"'].join('\n'));
  });
  it('writes NULL as \\N', () => {
    expect(formatCopy(orders, opts({ format: 'csv', nullText: '\\N', header: false })).split('\n')[1]).toBe('1039,refunded,45000.00,\\N');
  });
  it('groups numbers as shown, but not ids', () => {
    const got = formatCopy(orders, opts({ format: 'tsv', header: false, shown: true })).split('\n')[0].split('\t');
    expect(got[0]).toBe('1040');
    expect(got[2]).toBe(numText('1120000.00'));
    const src: CopySource = { ...orders, columns: [{ name: 'user_id', spec: int }, { name: 'qty', spec: int }], rows: [[12345, 12345]] };
    expect(formatCopy(src, opts({ format: 'csv', header: false, shown: true }))).toBe(`12345,${/[,"]/.test(numText(12345)) ? `"${numText(12345)}"` : numText(12345)}`);
  });
  it('writes special cells as the grid does', () => {
    const src: CopySource = { ...orders, columns: [{ name: 'b', spec: bin }, { name: 'c', spec: txt }], rows: [[{ $bin: 'beef', len: 9 }, { $cut: 'long tex' }]] };
    expect(formatCopy(src, opts({ format: 'tsv', header: false }))).toBe('0xbeef…\tlong tex');
  });
});

describe('formatCopy: INSERT', () => {
  it('writes one INSERT per row with MySQL quoting', () => {
    expect(formatCopy(orders, opts({ format: 'insert' }))).toBe(
      [
        "INSERT INTO `shop`.`orders` (`id`, `status`, `total`, `note`) VALUES (1040, 'paid', 1120000.00, 'it''s \"fine\"');",
        "INSERT INTO `shop`.`orders` (`id`, `status`, `total`, `note`) VALUES (1039, 'refunded', 45000.00, NULL);",
      ].join('\n'),
    );
  });
  it('writes one INSERT for all rows, without the schema', () => {
    expect(formatCopy(orders, opts({ format: 'insert', oneInsert: true, qualified: false }))).toBe(
      ["INSERT INTO `orders` (`id`, `status`, `total`, `note`) VALUES", "  (1040, 'paid', 1120000.00, 'it''s \"fine\"'),", "  (1039, 'refunded', 45000.00, NULL);"].join('\n'),
    );
  });
  it('quotes names and strings per driver', () => {
    const src: CopySource = { driver: 'postgres', schema: 'public', table: 'we"ird', columns: [{ name: 'a"b', spec: txt }], rows: [['back\\slash \'q\'']] };
    expect(formatCopy(src, opts({ format: 'insert' }))).toBe(`INSERT INTO "public"."we""ird" ("a""b") VALUES ('back\\slash ''q''');`);
    expect(formatCopy({ ...src, driver: 'mysql', table: 'we`ird', columns: [{ name: 'a`b', spec: txt }] }, opts({ format: 'insert' }))).toBe(
      "INSERT INTO `public`.`we``ird` (`a``b`) VALUES ('back\\\\slash ''q''');",
    );
    expect(formatCopy({ ...src, driver: 'sqlite', schema: '' }, opts({ format: 'insert' }))).toBe(`INSERT INTO "we""ird" ("a""b") VALUES ('back\\slash ''q''');`);
  });
  it('names a query result `result`', () => {
    expect(formatCopy({ driver: 'postgres', schema: 'public', table: '', columns: [{ name: 'n' }], rows: [[1]] }, opts({ format: 'insert' }))).toBe('INSERT INTO result ("n") VALUES (1);');
  });
  it('writes booleans per driver', () => {
    const my: CopySource = { driver: 'mysql', schema: '', table: 't', columns: [{ name: 'on', spec: boolMy }], rows: [[1], [0], [true]] };
    expect(formatCopy(my, opts({ format: 'insert', oneInsert: true }))).toBe('INSERT INTO `t` (`on`) VALUES\n  (1),\n  (0),\n  (1);');
    const pg: CopySource = { driver: 'postgres', schema: '', table: 't', columns: [{ name: 'on', spec: boolPg }, { name: 'x' }], rows: [[true, false], ['f', true], [null, null]] };
    expect(formatCopy(pg, opts({ format: 'insert', oneInsert: true }))).toBe('INSERT INTO "t" ("on", "x") VALUES\n  (TRUE, FALSE),\n  (FALSE, TRUE),\n  (NULL, NULL);');
    expect(formatCopy({ ...pg, driver: 'sqlite' }, opts({ format: 'insert', oneInsert: true }))).toContain('(1, 0)');
  });
  it('quotes a number in a text column and a bad number', () => {
    const src: CopySource = { driver: 'postgres', schema: '', table: 't', columns: [{ name: 'code', spec: txt }, { name: 'n', spec: int }, { name: 'f', spec: flt }], rows: [['007', 'abc', '1.5e3']] };
    expect(formatCopy(src, opts({ format: 'insert' }))).toBe(`INSERT INTO "t" ("code", "n", "f") VALUES ('007', 'abc', 1.5e3);`);
  });
  it('writes JSON, dates and binary', () => {
    const cols = [
      { name: 'j', spec: json },
      { name: 'd', spec: date },
      { name: 'b', spec: bin },
    ];
    const rows = [
      [{ a: "it's" }, '2026-12-07', { $bin: 'deadbeef', len: 4 }],
      ['[1,2]', null, { $bin: 'dead', len: 100 }],
    ];
    expect(formatCopy({ driver: 'mysql', schema: '', table: 't', columns: cols, rows }, opts({ format: 'insert', oneInsert: true }))).toBe(
      ["INSERT INTO `t` (`j`, `d`, `b`) VALUES", `  ('{"a":"it''s"}', '2026-12-07', X'deadbeef'),`, "  ('[1,2]', NULL, '0xdead…');"].join('\n'),
    );
    expect(formatCopy({ driver: 'postgres', schema: '', table: 't', columns: cols, rows: [rows[0]] }, opts({ format: 'insert' }))).toBe(
      `INSERT INTO "t" ("j", "d", "b") VALUES ('{"a":"it''s"}', '2026-12-07', '\\xdeadbeef');`,
    );
  });
  it('writes a cut text as what is shown', () => {
    expect(formatCopy({ driver: 'sqlite', schema: '', table: 't', columns: [{ name: 'c', spec: txt }], rows: [[{ $cut: 'abc' }]] }, opts({ format: 'insert' }))).toBe(`INSERT INTO "t" ("c") VALUES ('abc');`);
  });
  it('writes nothing for no rows', () => {
    expect(formatCopy({ ...orders, rows: [] }, opts({ format: 'insert' }))).toBe('');
  });
});

describe('formatCopy: UPDATE', () => {
  it('sets the other columns by the key', () => {
    expect(formatCopy(orders, opts({ format: 'update' }))).toBe(
      [
        "UPDATE `shop`.`orders` SET `status` = 'paid', `total` = 1120000.00, `note` = 'it''s \"fine\"' WHERE `id` = 1040;",
        "UPDATE `shop`.`orders` SET `status` = 'refunded', `total` = 45000.00, `note` = NULL WHERE `id` = 1039;",
      ].join('\n'),
    );
  });
  it('takes a key that is not among the copied columns, and a composite key', () => {
    const src: CopySource = {
      driver: 'postgres',
      schema: 'public',
      table: 'items',
      columns: [{ name: 'qty', spec: int }],
      rows: [[3]],
      keys: [{ order_id: 7, sku: 'A-1' }],
    };
    expect(formatCopy(src, opts({ format: 'update', qualified: false }))).toBe(`UPDATE "items" SET "qty" = 3 WHERE "order_id" = 7 AND "sku" = 'A-1';`);
  });
  it('says when there is no key', () => {
    expect(formatCopy({ ...orders, keys: undefined }, opts({ format: 'update' }))).toBe('-- no primary key: UPDATE needs one');
    expect(formatCopy({ ...orders, keys: [] }, opts({ format: 'update' }))).toBe('-- no primary key: UPDATE needs one');
  });
});

describe('formatCopy: JSON', () => {
  it('types the values', () => {
    const src: CopySource = {
      driver: 'postgres',
      schema: '',
      table: 't',
      columns: [
        { name: 'id', spec: int },
        { name: 'big', spec: int },
        { name: 'total', spec: dec },
        { name: 'f', spec: flt },
        { name: 'ok', spec: boolPg },
        { name: 'j', spec: json },
        { name: 'bad', spec: json },
        { name: 'n', spec: txt },
        { name: 'raw' },
      ],
      rows: [['12', '9223372036854775807', '10.50', '2.5', 't', '{"a":[1]}', '{nope', null, 7]],
    };
    expect(JSON.parse(formatCopy(src, opts({ format: 'json' })))).toEqual([
      { id: 12, big: '9223372036854775807', total: '10.50', f: 2.5, ok: true, j: { a: [1] }, bad: '{nope', n: null, raw: 7 },
    ]);
    expect(formatCopy({ ...src, columns: [{ name: 'a', spec: int }], rows: [[1]] }, opts({ format: 'json' }))).toBe('[\n  {\n    "a": 1\n  }\n]');
  });
  it('writes MySQL booleans as booleans', () => {
    expect(JSON.parse(formatCopy({ driver: 'mysql', schema: '', table: 't', columns: [{ name: 'b', spec: boolMy }], rows: [[1], [0]] }, opts({ format: 'json' })))).toEqual([{ b: true }, { b: false }]);
  });
});

describe('formatCopy: Markdown and HTML', () => {
  const src: CopySource = { driver: 'mysql', schema: '', table: 't', columns: [{ name: 'a', spec: txt }, { name: 'b', spec: txt }], rows: [['x|y', 'one\ntwo'], ['<b>&', null]] };
  it('writes a pipe table', () => {
    expect(formatCopy(src, opts({ format: 'markdown' }))).toBe(['| a | b |', '| --- | --- |', '| x\\|y | one<br>two |', '| <b>& | NULL |'].join('\n'));
    expect(formatCopy(src, opts({ format: 'markdown', header: false, rowNumbers: true, nullText: '' }))).toBe(
      ['|  |  |  |', '| --- | --- | --- |', '| 1 | x\\|y | one<br>two |', '| 2 | <b>& |  |'].join('\n'),
    );
  });
  it('writes an escaped HTML table', () => {
    expect(formatCopy(src, opts({ format: 'html' }))).toBe(
      ['<table>', '<thead>', '<tr><th>a</th><th>b</th></tr>', '</thead>', '<tbody>', '<tr><td>x|y</td><td>one\ntwo</td></tr>', '<tr><td>&lt;b&gt;&amp;</td><td>NULL</td></tr>', '</tbody>', '</table>'].join('\n'),
    );
    expect(formatCopy(src, opts({ format: 'html', header: false }))).not.toContain('<thead>');
  });
});

describe('formatCopy: IN', () => {
  it('lists one column without duplicates', () => {
    const src: CopySource = { driver: 'postgres', schema: '', table: 't', columns: [{ name: 'id', spec: int }], rows: [[3], [1], [3], [2]] };
    expect(formatCopy(src, opts({ format: 'in' }))).toBe('(3, 1, 2)');
  });
  it('writes a line per column', () => {
    expect(formatCopy(orders, opts({ format: 'in' }))).toBe(
      ['`id` IN (1040, 1039)', "`status` IN ('paid', 'refunded')", '`total` IN (1120000.00, 45000.00)', "`note` IN ('it''s \"fine\"', NULL)"].join('\n'),
    );
  });
});

describe('quickCopy', () => {
  it('writes tabs, empty NULL and Excel quoting', () => {
    expect(quickCopy(['a', 'b'], [['x', null], ['a\tb', 'say "hi"'], [1, true]])).toBe(['x\t', '"a\tb"\t"say ""hi"""', '1\ttrue'].join('\n'));
    expect(quickCopy(['a', 'b'], [['x', 'y']], true)).toBe('a\tb\nx\ty');
  });
});

describe('parseClip', () => {
  it('splits tabs and drops one trailing newline', () => {
    expect(parseClip('a\tb\n1\t2\n')).toEqual({ rows: [['a', 'b'], ['1', '2']], sep: '\t' });
    expect(parseClip('a\tb\r\n1\t2\r\n')).toEqual({ rows: [['a', 'b'], ['1', '2']], sep: '\t' });
    expect(parseClip('a\n\n').rows).toEqual([['a'], ['']]);
  });
  it('reads quoted fields with separators, quotes and newlines', () => {
    expect(parseClip('"a\tb"\t"say ""hi"""\n"one\r\ntwo"\tx').rows).toEqual([
      ['a\tb', 'say "hi"'],
      ['one\r\ntwo', 'x'],
    ]);
    expect(parseClip('x,"1,5",y\n', ',').rows).toEqual([['x', '1,5', 'y']]);
  });
  it('keeps a quote inside an unquoted field', () => {
    expect(parseClip('5" pipe\t2').rows).toEqual([['5" pipe', '2']]);
  });
  it('guesses the separator', () => {
    expect(parseClip('a,b,c\n1,2,3').sep).toBe(',');
    expect(parseClip('a;b;c\n1;2,5;3').sep).toBe(';');
    expect(parseClip('a;b\n1,5;2\n3,5;4').sep).toBe(';');
    expect(parseClip('a|b|c\n1|2|3').sep).toBe('|');
    expect(parseClip('a\tb,c').sep).toBe('\t');
    expect(parseClip('just one').sep).toBe('\t');
    expect(parseClip('"x,y";z\n"1,2";3').sep).toBe(';');
  });
  it('uses the separator given', () => {
    expect(parseClip('a,b;c', ';')).toEqual({ rows: [['a,b', 'c']], sep: ';' });
  });
  it('reads empty text and empty fields', () => {
    expect(parseClip('')).toEqual({ rows: [], sep: '\t' });
    expect(parseClip('\t\n').rows).toEqual([['', '']]);
    expect(parseClip('a,,c', ',').rows).toEqual([['a', '', 'c']]);
  });
});

describe('headerMatch', () => {
  const cols = ['id', 'user_id', 'status', 'total'];
  it('sees names', () => {
    expect(headerMatch(['user_id', 'Status', ' TOTAL ', 'name'], cols)).toBe(true);
    expect(headerMatch(['user_id'], cols)).toBe(true);
  });
  it('sees values', () => {
    expect(headerMatch(['77', 'paid', '249000.00'], cols)).toBe(false);
    expect(headerMatch(['user_id', 'x', 'y', 'z'], cols)).toBe(false);
    expect(headerMatch(['id', 'x'], cols)).toBe(false);
    expect(headerMatch([], cols)).toBe(false);
  });
});

describe('pasteValue', () => {
  const on = { nullWord: true, emptyDefault: true };
  const off = { nullWord: false, emptyDefault: false };
  it('reads NULL', () => {
    expect(pasteValue(txt, 'null', on)).toEqual({ value: null });
    expect(pasteValue(txtNN, 'NULL', on)).toEqual({ value: null, error: 'needs a value (NOT NULL)' });
    expect(pasteValue(txt, 'NULL', off)).toEqual({ value: 'NULL' });
    expect(pasteValue(undefined, 'NULL', on)).toEqual({ value: null });
  });
  it('leaves an empty cell to the default', () => {
    expect(pasteValue(int, '', on)).toEqual({ unset: true });
    expect(pasteValue(undefined, '', on)).toEqual({ unset: true });
  });
  it('reads an empty cell without the default', () => {
    expect(pasteValue(txt, '', off)).toEqual({ value: null });
    expect(pasteValue(txtNN, '', off)).toEqual({ value: '' });
    expect(pasteValue(boolMy, '', off)).toEqual({ value: false });
    expect(pasteValue(int, '', off)).toEqual({ value: '', error: 'needs a value (NOT NULL)' });
    expect(pasteValue(undefined, '', off)).toEqual({ value: '' });
  });
  it('parses by kind', () => {
    expect(pasteValue(int, ' 42 ', on)).toEqual({ value: '42' });
    expect(pasteValue(int, '4.2', on)).toMatchObject({ value: '4.2', error: expect.stringMatching(/whole number/) });
    expect(pasteValue(dec, '249000.5', on)).toEqual({ value: '249000.5' });
    expect(pasteValue(dec, '1.234', on)).toMatchObject({ value: '1.234', error: expect.any(String) });
    expect(pasteValue(boolPg, 'yes', on)).toEqual({ value: true });
    expect(pasteValue(boolPg, 'maybe', on)).toEqual({ value: 'maybe', error: 'true or false' });
    expect(pasteValue(status, 'PAID', on)).toEqual({ value: 'paid' });
    expect(pasteValue(status, 'lunas', on)).toEqual({ value: 'lunas', error: 'not one of pending, paid, refunded, failed' });
    expect(pasteValue(date, '7/12/2026', on)).toEqual({ value: '2026-12-07' });
    expect(pasteValue(date, '2026-02-30', on)).toMatchObject({ error: expect.stringMatching(/not a date/) });
    expect(pasteValue(json, '{"a":1}', on)).toEqual({ value: '{"a":1}' });
    expect(pasteValue(json, '{a}', on)).toMatchObject({ value: '{a}', error: expect.stringMatching(/not valid JSON/) });
    expect(pasteValue(txt, 'x'.repeat(21), on)).toMatchObject({ error: expect.stringMatching(/too long/) });
    expect(pasteValue(undefined, 'anything', on)).toEqual({ value: 'anything' });
  });
});

import { describe, expect, it } from 'vitest';
import { boolOf, checkValue, keyFits, parseDate, parseInput, sendValue, specOf, type ColumnSpec } from './cellType';
import type { Column } from './types';

const col = (type: string, more: Partial<Column> = {}): Column => ({ name: 'c', type, nullable: false, ...more });
const spec = (type: string, more: Partial<Column> = {}, driver: 'mysql' | 'postgres' = 'postgres') => specOf(col(type, more), type, driver);
const value = (s: ColumnSpec, text: string) => {
  const r = parseInput(s, text);
  return r.ok ? r.value : `ERR ${r.error}`;
};

describe('specOf', () => {
  it('reads the kind of MySQL and PostgreSQL types', () => {
    expect(spec('bigint').kind).toBe('int');
    expect(spec('int(11) unsigned', {}, 'mysql')).toMatchObject({ kind: 'int', min: 0n, max: 4294967295n });
    expect(spec('tinyint(1)', {}, 'mysql')).toMatchObject({ kind: 'bool', numBool: true });
    expect(spec('boolean')).toMatchObject({ kind: 'bool', numBool: false });
    expect(spec('numeric(12,2)')).toMatchObject({ kind: 'decimal', precision: 12, scale: 2 });
    expect(spec('double precision').kind).toBe('float');
    expect(spec('date').kind).toBe('date');
    expect(spec('timestamp(0) without time zone')).toMatchObject({ kind: 'datetime', fraction: 0, tz: false });
    expect(spec('timestamp with time zone')).toMatchObject({ kind: 'datetime', tz: true, fraction: 6 });
    expect(spec('datetime', {}, 'mysql')).toMatchObject({ kind: 'datetime', fraction: 0 });
    expect(spec('time without time zone').kind).toBe('time');
    expect(spec('year(4)', {}, 'mysql').kind).toBe('year');
    expect(spec('jsonb').kind).toBe('json');
    expect(spec('uuid').kind).toBe('uuid');
    expect(spec('inet').kind).toBe('inet');
    expect(spec('character varying(255)')).toMatchObject({ kind: 'text', maxLen: 255 });
    expect(spec('varchar(20)', {}, 'mysql')).toMatchObject({ kind: 'text', maxLen: 20 });
    expect(spec('text')).toMatchObject({ kind: 'text', long: true });
    expect(spec('bytea').kind).toBe('readonly');
    expect(spec('integer[]').kind).toBe('text');
    expect(spec("enum('a','b')", { values: ['a', 'b'] }, 'mysql')).toMatchObject({ kind: 'enum', values: ['a', 'b'] });
    expect(spec("set('a','b')", { values: ['a', 'b'] }, 'mysql').kind).toBe('set');
    expect(spec('character varying(255)', { values: ['x', 'y'], valuesFrom: 'check' })).toMatchObject({ kind: 'enum', valuesFrom: 'check' });
    expect(spec('int', { extra: 'VIRTUAL GENERATED' }, 'mysql').kind).toBe('readonly');
  });

  it('knows what a new row may leave out', () => {
    expect(spec('bigint', { extra: 'auto_increment', key: 'PRI' }, 'mysql').auto).toBe(true);
    expect(spec('bigint', { default: "nextval('orders_id_seq'::regclass)" }).auto).toBe(true);
    expect(spec('integer', { default: '0' }).hasDefault).toBe(true);
  });
});

describe('parseInput', () => {
  it('takes whole numbers within the type', () => {
    const s = spec('bigint');
    expect(value(s, '1204')).toBe('1204');
    expect(value(s, ' -7 ')).toBe('-7');
    expect(value(s, '12a')).toMatch(/^ERR not a whole number/);
    expect(value(s, '1.5')).toMatch(/^ERR/);
    expect(value(s, '9223372036854775807')).toBe('9223372036854775807');
    expect(value(s, '9223372036854775808')).toMatch(/^ERR above/);
    expect(value(spec('tinyint(4)', {}, 'mysql'), '128')).toMatch(/^ERR above 127/);
    expect(value(spec('int unsigned', {}, 'mysql'), '-1')).toMatch(/unsigned/);
  });

  it('checks a decimal against its precision and scale', () => {
    const s = spec('numeric(12,2)');
    expect(value(s, '249000.50')).toBe('249000.50');
    expect(value(s, '249000.505')).toMatch(/at most 2 digits after the point/);
    expect(value(s, '12345678901')).toMatch(/at most 10 digits before/);
    expect(value(s, '.5')).toBe('0.5');
    expect(value(s, '1,5')).toMatch(/^ERR not a number/);
    expect(value(spec('float'), '1e6')).toBe('1e6');
  });

  it('reads dates as people type them, and only real ones', () => {
    const s = spec('date');
    expect(value(s, '2026-12-07')).toBe('2026-12-07');
    expect(value(s, '7/12/2026')).toBe('2026-12-07');
    expect(value(s, '2026/2/9')).toBe('2026-02-09');
    expect(value(s, '2026-02-31')).toMatch(/^ERR not a date/);
    expect(value(s, '2024-02-29')).toBe('2024-02-29');
    expect(value(s, '2025-02-29')).toMatch(/^ERR/);
    expect(parseDate('today', new Date(2026, 11, 9))).toBe('2026-12-09');
  });

  it('reads a date and time, its fractions and zone as the column keeps them', () => {
    const ts0 = spec('timestamp(0) without time zone');
    expect(value(ts0, '2026-12-07 14:05:32')).toBe('2026-12-07 14:05:32');
    expect(value(ts0, '2026-12-07T14:05')).toBe('2026-12-07 14:05:00');
    expect(value(ts0, '2026-12-07')).toBe('2026-12-07 00:00:00');
    expect(value(ts0, '2026-12-07 14:05:32.5')).toMatch(/no fractions/);
    expect(value(ts0, '2026-12-07 25:00')).toMatch(/no such time/);
    expect(value(ts0, '2026-12-07 14:05:32+07:00')).toMatch(/no time zone/);
    const tz = spec('timestamp with time zone');
    expect(value(tz, '2026-12-07 14:05:32.123456+07:00')).toBe('2026-12-07 14:05:32.123456+07:00');
    expect(value(tz, '2026-12-07 14:05:32Z')).toBe('2026-12-07 14:05:32+00');
    expect(value(spec('time'), '9:30')).toBe('09:30:00');
  });

  it('keeps an enum and a CHECK list to their values', () => {
    const s = spec('character varying(255)', { values: ['pending', 'paid'], valuesFrom: 'check' });
    expect(value(s, 'paid')).toBe('paid');
    expect(value(s, 'PAID')).toBe('paid');
    expect(value(s, 'lunas')).toMatch(/not one of pending, paid/);
    expect(value(spec("set('a','b','c')", { values: ['a', 'b', 'c'] }, 'mysql'), 'a, c')).toBe('a,c');
  });

  it('checks JSON, UUIDs, addresses and lengths', () => {
    expect(value(spec('jsonb'), '{"gift": true}')).toBe('{"gift": true}');
    expect(value(spec('jsonb'), '{"gift": true,}')).toMatch(/^ERR not valid JSON/);
    expect(value(spec('uuid'), '9B1E6F3A-0C1D-4C2A-9F0E-5D7B2A1C4E8F')).toBe('9b1e6f3a-0c1d-4c2a-9f0e-5d7b2a1c4e8f');
    expect(value(spec('uuid'), '9b1e')).toMatch(/^ERR/);
    expect(value(spec('inet'), '10.0.0.0/24')).toBe('10.0.0.0/24');
    expect(value(spec('inet'), '::1')).toBe('::1');
    expect(value(spec('inet'), '300.1.1.1')).toMatch(/^ERR/);
    expect(value(spec('varchar(5)', {}, 'mysql'), 'héllo')).toBe('héllo');
    expect(value(spec('varchar(5)', {}, 'mysql'), 'héllo!')).toMatch(/too long: 6 of at most 5/);
  });

  it('leaves empty text as text, and empties the others to NULL when allowed', () => {
    expect(value(spec('varchar(5)'), '')).toBe('');
    expect(value(spec('integer', { nullable: true }), '')).toBe(null);
    expect(value(spec('integer'), '')).toMatch(/NOT NULL/);
  });
});

describe('values kept and sent', () => {
  it('reads booleans as each database keeps them', () => {
    expect(boolOf(1)).toBe(true);
    expect(boolOf(0)).toBe(false);
    expect(boolOf('\u0001')).toBe(true);
    expect(boolOf('t')).toBe(true);
    expect(boolOf(null)).toBe(null);
  });

  it('marks what does not fit, and sends parsed values', () => {
    const int = spec('bigint');
    expect(checkValue(int, '12a')).toMatch(/not a whole number/);
    expect(checkValue(int, '12')).toBe(null);
    expect(checkValue(int, null)).toMatch(/NOT NULL/);
    expect(checkValue(spec('bigint', { extra: 'auto_increment' }, 'mysql'), null)).toBe(null);
    expect(sendValue(spec('date'), '7/12/2026')).toBe('2026-12-07');
    expect(sendValue(spec('tinyint(1)', {}, 'mysql'), true)).toBe(1);
    expect(sendValue(spec('boolean'), false)).toBe(false);
  });

  it('lets only the keys of a number into a number cell', () => {
    expect(keyFits(spec('bigint'), 'a')).toBe(false);
    expect(keyFits(spec('bigint'), '7')).toBe(true);
    expect(keyFits(spec('numeric(12,2)'), '.')).toBe(true);
    expect(keyFits(spec('text'), 'a')).toBe(true);
    expect(keyFits(spec('bigint'), 'Enter')).toBe(true);
  });
});

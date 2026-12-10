import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test, type Hub } from './hub';

// The database browser (docs/API-db.md) against real servers: a throwaway PostgreSQL and Redis in
// Docker, never anything else on the machine. scripts/e2e-shards.sh starts them once before its
// shards and names them in NB_E2E_DB (a container started while another shard's page loads fails
// it with ERR_NETWORK_CHANGED); a run of its own starts and removes its own. Each test gets a
// fresh database of its own. A table with filters, an export, an edit committed, a foreign key
// followed; the SQL editor with a dangerous statement rolled back; the DBeaver-like wizard; Redis
// keys and console; the board's card; a phone. Skipped where Docker or the images are missing.
// NB_DB_SHOTS=<dir> keeps screenshots.

const PG_IMAGE = 'postgres:18.6-alpine';
const REDIS_IMAGE = 'redis:8.4.8-alpine';
const NAME = `nb-dbtest-e2e-${process.pid}`;
const RUN_ON = ['light', 'dark', 'phone', 'tablet-landscape'];

/** The servers the shard script started: {pg, pgPort, redis, redisPort, pw}. */
const SHARED = process.env.NB_E2E_DB ? (JSON.parse(process.env.NB_E2E_DB) as { pg: string; pgPort: number; redis: string; redisPort: number; pw: string }) : null;
const PG_PW = SHARED?.pw ?? 'e2e-only-pw';
let pgName = `${NAME}-pg`;
let redisName = `${NAME}-rd`;

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function dockerReady(): boolean {
  try {
    docker('image', 'inspect', PG_IMAGE);
    docker('image', 'inspect', REDIS_IMAGE);
    return true;
  } catch {
    return false;
  }
}

const portOf = (c: string, p: string) => Number(docker('port', c, p).split('\n')[0].split(':').pop());

async function until(what: string, ok: () => boolean, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if (ok()) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${what} did not start`);
}

let pgPort = 0;
let redisPort = 0;
let started = false;
let ready = false;
const have = dockerReady();

const SHOP = `
  CREATE TABLE customers (id serial PRIMARY KEY, name text NOT NULL, city text, email text);
  CREATE TABLE orders (id serial PRIMARY KEY, customer_id int REFERENCES customers(id), total numeric(12,2) NOT NULL, status text NOT NULL DEFAULT 'new', created_at timestamptz DEFAULT now());
  INSERT INTO customers (name, city, email) SELECT 'Customer ' || g, (ARRAY['Jakarta','Bandung','Surabaya'])[1 + g % 3], 'c' || g || '@example.test' FROM generate_series(1, 40) g;
  INSERT INTO orders (customer_id, total, status) SELECT 1 + g % 40, (g * 12345) % 900000 / 100.0, (ARRAY['new','paid','shipped'])[1 + g % 3] FROM generate_series(1, 250) g;`;

const psql = (db: string, sql: string) => docker('exec', pgName, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1', '-tAc', sql);

/** A database of this test's own: 40 customers, 250 orders (84 paid). */
function freshShop(): string {
  const db = `shop_${Math.random().toString(36).slice(2, 10)}`;
  psql('postgres', `CREATE DATABASE ${db}`);
  psql(db, SHOP);
  return db;
}

test.beforeAll(async ({}, info) => {
  if (!have || !RUN_ON.includes(info.project.name) || ready) return;
  test.setTimeout(120_000);
  if (SHARED) {
    ({ pg: pgName, pgPort, redis: redisName, redisPort } = SHARED);
  } else {
    docker('run', '-d', '--rm', '--name', pgName, '-e', `POSTGRES_PASSWORD=${PG_PW}`, '-p', '127.0.0.1::5432', PG_IMAGE);
    docker('run', '-d', '--rm', '--name', redisName, '-p', '127.0.0.1::6379', REDIS_IMAGE);
    started = true;
    pgPort = portOf(pgName, '5432/tcp');
    redisPort = portOf(redisName, '6379/tcp');
  }
  // over TCP: the image's first, temporary server listens on its socket only
  await until('PostgreSQL', () => psql('postgres', 'SELECT 1') === '1');
  await until('Redis', () => docker('exec', redisName, 'redis-cli', 'ping') === 'PONG');
  // the same keys every time: tests of other projects may read them meanwhile
  for (const cmd of [
    ['SET', 'greeting', 'hello'],
    ['HSET', 'session:a1', 'user', '7', 'role', 'admin'],
    ['SET', 'session:b2', '{"cart":[1,2]}', 'EX', '3600'],
    ['DEL', 'queue:jobs'],
    ['RPUSH', 'queue:jobs', 'a', 'b', 'c'],
  ])
    docker('exec', redisName, 'redis-cli', ...cmd);
  // new containers bring up network interfaces: a page loading meanwhile fails with
  // ERR_NETWORK_CHANGED, so let the browser see them settle first
  if (started) await new Promise((r) => setTimeout(r, 3000));
  ready = true;
});

test.afterAll(() => {
  ready = false;
  if (!started) return;
  // only the two containers this file started, never the shard script's
  try {
    docker('rm', '-f', pgName, redisName);
  } catch {
    /* already gone */
  }
  started = false;
});

test.beforeEach(({}, info) => {
  test.skip(!have, `Docker with ${PG_IMAGE} and ${REDIS_IMAGE} is needed`);
  test.skip(!RUN_ON.includes(info.project.name), 'desktop in both themes, a phone and a tablet');
  test.skip(info.project.name === 'tablet-landscape' && !info.title.startsWith('a tablet'), 'the tablet runs its own test');
});

async function shot(page: Page, name: string) {
  const dir = process.env.NB_DB_SHOTS;
  if (dir) await page.screenshot({ path: join(dir, `${test.info().project.name}-${name}.png`) });
}

async function pgConnection(hub: Hub, pid: string, name: string, database = freshShop(), env = 'local') {
  return hub.call('POST', `/api/projects/${pid}/dbs`, {
    connection: { name, driver: 'postgres', env, host: '127.0.0.1', port: pgPort, database, user: 'postgres', savePassword: true, tls: 'off', reach: { kind: 'direct' } },
    secrets: { password: PG_PW },
  });
}

async function openDatabases(page: Page, pid: string) {
  await page.goto(`/p/${pid}/code`);
  const views = page.getByRole('navigation', { name: 'Views' });
  const phoneNav = page.getByRole('navigation', { name: 'Code view' });
  await expect(views.or(phoneNav).first()).toBeVisible({ timeout: 20_000 });
  if (await phoneNav.isVisible()) await phoneNav.getByRole('button', { name: 'Files', exact: true }).click();
  // the Databases side view (a phone's Files view shows it full size)
  await views.getByRole('button', { name: 'Databases', exact: true }).click();
  const side = page.locator('section.db-side');
  await expect(side).toBeVisible();
  return side;
}

/** The database tab in front: a table, an SQL editor, a Redis connection's keys. */
const obj = (page: Page) => page.locator('.tool-db:visible');

async function sqlRun(page: Page, sql: string) {
  const ed = page.locator('.tool-db:visible .db-sql-editor .cm-content');
  await ed.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  await page.keyboard.insertText(sql);
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+Enter');
}

test('a table: rows, a filter, an edit committed, a foreign key followed', async ({ page, hub }, info) => {
  test.skip(info.project.name === 'phone', 'desktop');
  test.setTimeout(90_000);
  const p = await hub.project('DB table');
  await pgConnection(hub, p.id, 'shop-pg');
  const ws = await openDatabases(page, p.id);

  await ws.getByRole('button', { name: /^shop-pg/ }).click();
  const tree = ws.getByRole('tree', { name: 'shop-pg schema' });
  await expect(tree.getByRole('button', { name: /^orders/ })).toBeVisible({ timeout: 20_000 });
  // the chosen connection folds and unfolds
  const card = ws.getByRole('button', { name: /^shop-pg/ });
  await expect(card).toHaveAttribute('aria-expanded', 'true');
  await card.click();
  await expect(card).toHaveAttribute('aria-expanded', 'false');
  await expect(tree).toHaveCount(0);
  await card.click();
  await expect(tree.getByRole('button', { name: /^orders/ })).toBeVisible();
  await tree.getByRole('button', { name: /^orders/ }).click();

  const tab = obj(page);
  const foot = tab.locator('.db-foot');
  await expect(foot).toContainText('1–100 of 250', { timeout: 15_000 });
  await expect(tab.getByRole('grid', { name: 'orders rows' }).locator('.db-grid-th')).toHaveCount(5);

  // status = paid
  await tab.getByRole('button', { name: 'Filter' }).click();
  await tab.getByLabel('Column').selectOption('status');
  await tab.getByLabel('Value').fill('paid');
  await tab.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(foot).toContainText('of 84');
  await shot(page, 'table');

  // the filtered rows as CSV, from the hub
  await tab.getByRole('button', { name: 'Export' }).click();
  const [file] = await Promise.all([page.waitForEvent('download'), tab.getByRole('menuitem', { name: /^CSV/ }).click()]);
  expect(file.suggestedFilename()).toBe('orders.csv');
  const csv = (await readFile((await file.path())!, 'utf8')).trim().split('\n');
  expect(csv[0]).toBe('id,customer_id,total,status,created_at');
  expect(csv).toHaveLength(85);
  expect(csv.slice(1).every((l) => l.split(',')[3] === 'paid')).toBe(true);

  // the first row's status, edited in the grid, reviewed and committed
  const grid = tab.getByRole('grid', { name: 'orders rows' });
  const statusCol = await grid.locator('.db-grid-th').evaluateAll((ths) => ths.findIndex((th) => th.textContent?.startsWith('status')));
  await grid.locator('.db-grid-row').first().locator('.db-grid-td').nth(statusCol).dblclick();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('shipped');
  await page.keyboard.press('Enter');
  await expect(foot).toContainText('1 change');
  await foot.getByRole('button', { name: 'Review SQL' }).click();
  const review = page.getByRole('dialog', { name: 'What Save runs' });
  await expect(review).toContainText(/UPDATE .*orders.* SET .*status.* = 'shipped' WHERE .*id.* = \d+/);
  await review.getByRole('button', { name: 'Save' }).click();
  await expect(review).toBeHidden();
  await expect(foot).toContainText('of 83');

  // a customer's row, from the order's foreign key
  await grid.locator('.db-fk-btn').first().click();
  await expect(obj(page).locator('.db-tbar-meta')).toContainText('customers');
  await expect(obj(page).locator('.db-foot')).toContainText('of 1');
  await expect(obj(page).locator('.db-fchip')).toContainText(/id\s*=\s*\d+/);
});

test('cells edit by their type: a whole number, a calendar, a CHECK list, a check box; Delete and Ctrl Delete', async ({ page, hub }, info) => {
  test.skip(info.project.name === 'phone', 'desktop');
  test.setTimeout(90_000);
  const db = freshShop();
  psql(
    db,
    `CREATE TABLE items (id serial PRIMARY KEY, qty int NOT NULL, due date, kind varchar(20) NOT NULL DEFAULT 'small' CHECK (kind IN ('small', 'big')), done boolean NOT NULL DEFAULT false, note varchar(5));
     INSERT INTO items (qty, due, kind, note) VALUES (1, '2026-03-10', 'small', 'alpha'), (2, NULL, 'small', 'beta'), (3, '2026-04-01', 'big', 'gamma');`,
  );
  const p = await hub.project('DB typed cells');
  await pgConnection(hub, p.id, 'typed-pg', db);
  const ws = await openDatabases(page, p.id);
  await ws.getByRole('button', { name: /^typed-pg/ }).click();
  const tree = ws.getByRole('tree', { name: 'typed-pg schema' });
  await tree.getByRole('button', { name: /^items/ }).click({ timeout: 20_000 });

  const tab = obj(page);
  const foot = tab.locator('.db-foot');
  const grid = tab.getByRole('grid', { name: 'items rows' });
  await expect(foot).toContainText('of 3', { timeout: 15_000 });
  const cols = await grid.locator('.db-grid-th').evaluateAll((ths) => ths.map((th) => th.querySelector('.db-grid-th-name')?.textContent?.trim() ?? ''));
  // rows by their note as loaded (a note emptied later keeps its row)
  const order = await grid.locator('.db-grid-row').evaluateAll((rs) => rs.map((r) => r.textContent ?? ''));
  const rowOf = (note: string) => grid.locator('.db-grid-row').nth(order.findIndex((t) => t.includes(note)));
  const cell = (note: string, col: string) => rowOf(note).locator('.db-grid-td').nth(cols.indexOf(col));

  // a whole number: letters are not typed in; one pasted in shows red and holds Save back
  await cell('alpha', 'qty').click();
  await page.keyboard.type('12a');
  await expect(grid.getByRole('textbox', { name: /^qty/ })).toHaveValue('12');
  await page.keyboard.press('Enter');
  await expect(cell('alpha', 'qty')).toHaveText('12');
  await cell('alpha', 'qty').dblclick();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('7x');
  await expect(page.locator('.db-float.db-cell-err')).toContainText('not a whole number');
  await page.keyboard.press('Enter');
  await expect(cell('alpha', 'qty')).toHaveClass(/is-bad/);
  await expect(foot).toContainText('1 invalid value');
  await expect(foot.getByRole('button', { name: /^Save/ })).toBeDisabled();
  await cell('alpha', 'qty').dblclick();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('7');
  await page.keyboard.press('Enter');
  await expect(foot).not.toContainText('invalid');

  // a date from the calendar
  await cell('alpha', 'due').dblclick();
  const month = page.getByRole('grid', { name: 'March 2026' });
  await expect(month).toBeVisible();
  await shot(page, 'calendar');
  await month.getByRole('gridcell', { name: '2026-03-21' }).click();
  await expect(cell('alpha', 'due')).toHaveText('2026-03-21');

  // a varchar whose CHECK lists its values: a list to pick from
  await cell('beta', 'kind').dblclick();
  const list = page.getByRole('listbox', { name: /kind/ });
  await expect(list.getByRole('option')).toHaveText(['small', 'big']);
  await list.getByRole('option', { name: 'big' }).click();
  await expect(cell('beta', 'kind')).toHaveText('big');

  // a boolean flips with a click; Delete empties a cell; Ctrl Delete marks a row to go
  await cell('beta', 'done').getByRole('checkbox').click();
  await expect(cell('beta', 'done').getByRole('checkbox')).toHaveAttribute('aria-checked', 'true');
  await cell('beta', 'note').click();
  await page.keyboard.press('Delete');
  await expect(cell('beta', 'note')).toHaveText('NULL');
  await cell('gamma', 'qty').click();
  await page.keyboard.press('ControlOrMeta+Delete');
  await expect(rowOf('gamma')).toHaveClass(/is-del/);
  await expect(foot).toContainText('1 deleted');
  await shot(page, 'typed');

  await foot.getByRole('button', { name: 'Review SQL' }).click();
  const review = page.getByRole('dialog', { name: 'What Save runs' });
  await expect(review).toContainText(/SET .*due.* = '2026-03-21'/);
  await expect(review).toContainText(/SET .*done.* = TRUE.*kind.* = 'big'.*note.* = NULL/);
  await expect(review).toContainText(/DELETE FROM .*items/);
  await review.getByRole('button', { name: 'Save' }).click();
  await expect(review).toBeHidden();
  await expect(foot).toContainText('of 2');
  // the row's form: the same editors, a list for the CHECK, a calendar for the date
  await tab.getByRole('button', { name: 'Row 1', exact: true }).dblclick();
  const form = tab.getByRole('complementary', { name: 'The row' });
  await expect(form.getByRole('combobox', { name: /^kind/ })).toHaveValue('small');
  await form.getByLabel(/^qty/).fill('8b');
  await expect(form.locator('.db-field-err')).toContainText('not a whole number');
  await form.getByRole('button', { name: 'Pick a date' }).click();
  await expect(page.getByRole('grid', { name: 'March 2026' })).toBeVisible();
  await shot(page, 'row');
  await page.keyboard.press('Escape');
  await form.getByLabel(/^qty/).fill('7');
  await expect(foot).not.toContainText('change');
  expect(psql(db, "SELECT concat_ws(' ', qty, coalesce(due::text, 'NULL'), kind, done, coalesce(note, 'NULL')) FROM items ORDER BY id")).toBe('7 2026-03-21 small f alpha\n2 NULL big t NULL');
});

test('the grid as DBeaver’s: a column menu, rows picked and set at once, undo, records, copy and paste', async ({ page, hub, context }, info) => {
  test.skip(info.project.name === 'phone', 'desktop');
  test.setTimeout(120_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const db = freshShop();
  psql(
    db,
    `CREATE TABLE tags (id serial PRIMARY KEY, name varchar(20) NOT NULL, level int, state varchar(10) NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'paid', 'shipped')));
     INSERT INTO tags (name, level, state) VALUES ('a', 1, 'new'), ('b', 2, 'new'), ('c', NULL, 'paid'), ('d', 4, 'shipped'), ('e', 5, 'paid');`,
  );
  const p = await hub.project('DB grid tools');
  await pgConnection(hub, p.id, 'grid-pg', db);
  const ws = await openDatabases(page, p.id);
  await ws.getByRole('button', { name: /^grid-pg/ }).click();
  await ws.getByRole('tree', { name: 'grid-pg schema' }).getByRole('button', { name: /^tags/ }).click({ timeout: 20_000 });

  const tab = obj(page);
  const foot = tab.locator('.db-foot');
  const grid = tab.getByRole('grid', { name: 'tags rows' });
  await expect(foot).toContainText('of 5', { timeout: 15_000 });
  // by id, so a row's number is its id
  await grid.locator('.db-grid-th-btn').first().click();
  await expect(grid.locator('.db-grid-th').first()).toHaveAttribute('aria-sort', 'ascending');
  // a header's name, without its sort's arrow
  const names = () => grid.locator('.db-grid-th').evaluateAll((ths) => ths.map((th) => (th.querySelector('.db-grid-th-name')?.textContent ?? '').replace(/[↑↓]/g, '').trim()));
  const cols = await names();
  const cell = (row: number, col: string) => grid.locator('.db-grid-row').nth(row - 1).locator('.db-grid-td').nth(cols.indexOf(col));
  const head = (col: string) => grid.locator('.db-grid-th').nth(cols.indexOf(col));

  // the column menu: its distinct values with their counts, two picked as a filter
  await head('state').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Pick from distinct values…' }).click();
  const pick = page.getByRole('dialog', { name: 'Distinct values of state' });
  await expect(pick.locator('label', { hasText: 'paid' })).toContainText('2');
  await expect(pick.locator('label', { hasText: 'shipped' })).toContainText('1');
  await shot(page, 'distinct');
  await pick.locator('label', { hasText: 'paid' }).click();
  await pick.locator('label', { hasText: 'shipped' }).click();
  await pick.getByRole('button', { name: 'Apply' }).click();
  await expect(tab.locator('.db-fchip')).toContainText(/state\s*in\s*paid, shipped/);
  await expect(foot).toContainText('of 3');
  await head('state').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Remove its filters' }).click();
  await expect(foot).toContainText('of 5');
  // a quick filter by the column's type: a number takes only a number
  await head('level').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Filter this column…' }).click();
  const qf = page.getByRole('dialog', { name: 'Filter level' });
  await qf.getByLabel('Operator').selectOption('>=');
  await qf.getByLabel('Value of level').fill('4x');
  await expect(qf.getByRole('button', { name: 'Filter' })).toBeDisabled();
  await qf.getByLabel('Value of level').fill('4');
  await qf.getByRole('button', { name: 'Filter' }).click();
  await expect(foot).toContainText('of 2');
  await tab.getByRole('button', { name: 'Remove the filter on level' }).click();
  await expect(foot).toContainText('of 5');

  // hidden and pinned, kept for the table
  await head('level').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Hide the column' }).click();
  await expect(grid.locator('.db-grid-th')).toHaveCount(cols.length - 1);
  await head('id').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Pin to the left' }).click();
  await expect(grid.locator('.db-grid-th.is-pin')).toHaveCount(1);
  await grid.getByRole('button', { name: '1 hidden column: show' }).click();
  await page.getByRole('menuitem', { name: 'Show all columns' }).click();
  await expect(grid.locator('.db-grid-th')).toHaveCount(cols.length);
  expect(await names()).toEqual(cols);

  // rows picked by their number: one value set in all of them, then undone and redone
  await grid.getByRole('button', { name: 'Row 1', exact: true }).click();
  await grid.getByRole('button', { name: 'Row 3', exact: true }).click({ modifiers: ['Shift'] });
  const bar = tab.getByRole('toolbar', { name: 'Picked rows' });
  await expect(bar).toContainText('3 rows picked');
  await bar.getByRole('button', { name: 'Set value…' }).click();
  const set = page.getByRole('dialog', { name: 'Set a value in 3 rows' });
  await set.getByLabel('Column').selectOption('state');
  await set.getByRole('combobox', { name: 'Value' }).selectOption('shipped');
  await set.getByRole('button', { name: 'Set in 3 rows' }).click();
  await expect(foot).toContainText('3 changes');
  for (const r of [1, 2, 3]) await expect(cell(r, 'state')).toHaveClass(/is-edited/);
  await shot(page, 'bulk');
  await cell(5, 'name').click();
  await expect(bar).toBeHidden();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(foot).not.toContainText('change');
  await page.keyboard.press('ControlOrMeta+y');
  await expect(foot).toContainText('3 changes');

  // Tab: the picked rows as records, side by side; a cell edited there
  await grid.getByRole('button', { name: 'Row 4', exact: true }).click();
  await grid.getByRole('button', { name: 'Row 5', exact: true }).click({ modifiers: ['ControlOrMeta'] });
  await page.keyboard.press('Tab');
  const rec = tab.getByRole('grid', { name: 'tags as records' });
  await expect(rec.getByRole('columnheader')).toHaveText(['Column', 'Row 4', 'Row 5']);
  await rec.getByRole('gridcell', { name: 'level, row 5' }).dblclick();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('50');
  await page.keyboard.press('Enter');
  await expect(foot).toContainText('4 changes');
  await shot(page, 'record');
  await page.keyboard.press('Tab');
  await expect(rec).toBeHidden();
  await expect(cell(5, 'level')).toHaveText('50');

  // Ctrl C: a range as tab-separated text; Ctrl V: such text over cells, checked by the column
  await cell(1, 'name').click();
  await cell(2, 'level').click({ modifiers: ['Shift'] });
  await expect(grid.locator('.db-grid-td[aria-selected="true"]')).toHaveCount(4);
  await page.keyboard.press('ControlOrMeta+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('a\t1\nb\t2');
  await cell(4, 'name').click();
  const paste = (text: string) =>
    grid.evaluate((el, t) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', t);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, text);
  await paste('x\t7\ny\tten');
  await expect(cell(4, 'name')).toHaveText('x');
  await expect(cell(5, 'level')).toHaveClass(/is-bad/);
  await expect(foot.getByRole('button', { name: 'Save' })).toBeDisabled();
  await shot(page, 'paste');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(cell(4, 'name')).toHaveText('d');
  await paste('x\t7\ny\t8');
  await expect(cell(5, 'level')).toHaveText('8');

  // Advanced copy: the picked cells as SQL
  await cell(1, 'id').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Advanced copy…' }).click();
  const adv = page.getByRole('dialog', { name: 'Advanced copy' });
  await adv.getByRole('radio', { name: 'SQL INSERT' }).click();
  await expect(adv.locator('pre')).toContainText(/INSERT INTO "public"\."tags" \("id"\) VALUES \(1\);/);
  await shot(page, 'advcopy');
  await adv.getByRole('button', { name: 'Cancel' }).click();

  // Ctrl Delete on picked rows: marked, saved with the rest
  await grid.getByRole('button', { name: 'Row 3', exact: true }).click();
  await grid.getByRole('button', { name: 'Row 3', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete the row' }).click();
  await expect(grid.locator('.db-grid-row').nth(2)).toHaveClass(/is-del/);
  await foot.getByRole('button', { name: 'Review SQL' }).click();
  const review = page.getByRole('dialog', { name: 'What Save runs' });
  await review.getByRole('button', { name: 'Save' }).click();
  await expect(review).toBeHidden();
  await expect(foot).toContainText('of 4');
  expect(psql(db, "SELECT string_agg(concat_ws(' ', id, name, coalesce(level::text, 'NULL'), state), ', ' ORDER BY id) FROM tags")).toBe('1 a 1 shipped, 2 b 2 shipped, 4 x 7 shipped, 5 y 8 paid');

  // other rows (an order, a filter, a page) wait for changes not saved: saved or discarded first
  await cell(1, 'name').dblclick();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('z');
  await page.keyboard.press('Enter');
  await expect(foot).toContainText('1 change');
  const nameHead = grid.locator('.db-grid-th-btn').nth(cols.indexOf('name'));
  await nameHead.click();
  const leave = page.getByRole('dialog', { name: 'Changes not saved' });
  await expect(leave).toContainText('1 change on these rows is not saved');
  await shot(page, 'leave');
  await leave.getByRole('button', { name: 'Cancel' }).click();
  await expect(foot).toContainText('1 change');
  await expect(grid.locator('.db-grid-th').first()).toHaveAttribute('aria-sort', 'ascending');
  await nameHead.click();
  await leave.getByRole('button', { name: 'Discard' }).click();
  await expect(grid.locator('.db-grid-th').nth(cols.indexOf('name'))).toHaveAttribute('aria-sort', 'ascending');
  await expect(foot).not.toContainText('change');
  await expect(cell(1, 'name')).toHaveText('a');
});

test('the SQL editor: results, a chart, and a DELETE without WHERE rolled back', async ({ page, hub }, info) => {
  test.skip(info.project.name === 'phone', 'desktop');
  test.setTimeout(90_000);
  const p = await hub.project('DB sql');
  await pgConnection(hub, p.id, 'shop-sql');
  const ws = await openDatabases(page, p.id);
  const side = ws;
  await side.getByRole('button', { name: /^shop-sql/ }).click();
  await side.getByRole('button', { name: 'Actions for shop-sql' }).click();
  await page.getByRole('menuitem', { name: 'New SQL editor' }).click();

  await sqlRun(page, 'SELECT status, count(*) AS n FROM orders GROUP BY status ORDER BY status;');
  const body = obj(page);
  await expect(body.getByRole('tab', { name: /Result 1 · 3 rows/ })).toBeVisible({ timeout: 15_000 });
  await expect(body.getByRole('grid', { name: 'Result' }).locator('.db-grid-row')).toHaveCount(3);
  await body.getByRole('tab', { name: 'Chart' }).click();
  await expect(body.locator('.db-chart-row')).toHaveCount(3);
  await shot(page, 'sql');

  // every row, asked with the connection's name, run in a transaction, rolled back
  await sqlRun(page, 'DELETE FROM orders');
  const ask = page.getByRole('dialog', { name: 'This deletes every row of orders' });
  await expect(ask).toContainText('≈250 rows');
  const run = ask.getByRole('button', { name: 'Run in a transaction' });
  await expect(run).toBeDisabled();
  await ask.getByLabel('Type shop-sql to run it').fill('shop-sql');
  await shot(page, 'danger');
  await run.click();
  await expect(body.locator('.db-txbar')).toContainText('250 row(s) changed inside a transaction');
  await body.locator('.db-txbar').getByRole('button', { name: 'Roll back' }).click();
  await expect(body.locator('.db-txbar')).toBeHidden();
  await sqlRun(page, 'SELECT count(*) AS n FROM orders');
  await body.getByRole('tab', { name: 'Table' }).click();
  await expect(body.getByRole('grid', { name: 'Result' }).locator('.db-grid-td').first()).toHaveText('250');
});

test('several databases of one PostgreSQL connection: a tree, a table and an editor on another', async ({ page, hub }, info) => {
  test.skip(info.project.name === 'phone', 'desktop');
  test.setTimeout(90_000);
  const p = await hub.project('DB many');
  const [main, other] = [freshShop(), freshShop()];
  psql(other, `CREATE SCHEMA audit; CREATE TABLE audit.events (id int PRIMARY KEY); DELETE FROM orders WHERE id > 7`);
  const c = await hub.call('POST', `/api/projects/${p.id}/dbs`, {
    connection: { name: 'many-pg', driver: 'postgres', env: 'local', host: '127.0.0.1', port: pgPort, database: main, databases: { mode: 'only', list: [main, other] }, user: 'postgres', savePassword: true, tls: 'off', reach: { kind: 'direct' } },
    secrets: { password: PG_PW },
  });
  const listed = await hub.call('GET', `/api/dbs/${c.id}/databases`);
  expect(listed.databases.map((d: { name: string }) => d.name)).toEqual([main, other]);
  expect(listed.main).toBe(main);

  const ws = await openDatabases(page, p.id);
  await ws.getByRole('button', { name: /^many-pg/ }).click();
  const tree = ws.getByRole('tree', { name: 'many-pg schema' });
  // the main database opens by itself, the other waits folded
  await expect(tree.getByRole('button', { name: `Database ${main}` })).toHaveAttribute('aria-expanded', 'true', { timeout: 20_000 });
  const otherNode = tree.getByRole('button', { name: `Database ${other}` });
  await expect(otherNode).toHaveAttribute('aria-expanded', 'false');
  await otherNode.click();
  await expect(tree.getByRole('button', { name: 'Schema audit' })).toBeVisible({ timeout: 15_000 });
  await shot(page, 'many-tree');

  // the other database's orders: 7 rows, not the main one's 250
  await tree.getByRole('button', { name: /^orders/ }).nth(1).click();
  const tab = obj(page);
  await expect(tab.locator('.db-foot')).toContainText('of 7', { timeout: 15_000 });
  await expect(tab.locator('.db-tbar-meta')).toContainText(`${other} · public.orders`);

  // an SQL editor on it, from its menu
  await tree.getByRole('button', { name: `Actions for ${other}` }).click();
  await page.getByRole('menuitem', { name: 'New SQL editor here' }).click();
  const body = obj(page);
  await expect(body.getByRole('combobox', { name: 'Database' })).toHaveValue(other, { timeout: 15_000 });
  await sqlRun(page, 'SELECT current_database() AS db');
  await body.getByRole('tab', { name: 'Table' }).click();
  await expect(body.getByRole('grid', { name: 'Result' }).locator('.db-grid-td').first()).toHaveText(other, { timeout: 15_000 });

  // a database the connection does not show is refused
  const refused = await page.request.get(`/api/dbs/${c.id}/schema?database=postgres`, { headers: { 'X-NextBoard': '1' } });
  expect(refused.status()).toBe(400);
  expect(await refused.text()).toContain('not shown on the connection');
});

test('a new connection in the DBeaver flow: Production is read-only', async ({ page, hub }, info) => {
  test.skip(info.project.name === 'phone', 'desktop');
  test.setTimeout(90_000);
  const p = await hub.project('DB wizard');
  const shop = freshShop();
  const ws = await openDatabases(page, p.id);
  await ws.getByRole('button', { name: 'New connection' }).first().click();

  const dlg = page.getByRole('dialog', { name: 'Select your database' });
  await dlg.getByRole('option', { name: /PostgreSQL/ }).click();
  await shot(page, 'wizard-select');
  await dlg.getByRole('button', { name: 'Next ›' }).click();

  const main = page.getByRole('dialog', { name: 'Connection settings' });
  await main.getByRole('textbox', { name: 'Host', exact: true }).fill('127.0.0.1');
  await main.getByRole('textbox', { name: 'Port', exact: true }).fill(String(pgPort));
  await main.getByRole('combobox', { name: 'Main database' }).fill(shop);
  await main.getByLabel('Username').fill('postgres');
  await main.getByLabel('Password', { exact: true }).fill(PG_PW);
  await main.getByRole('button', { name: 'Test connection…' }).click();
  await expect(main.locator('.db-test-ok')).toContainText(/Connected · PostgreSQL 18/, { timeout: 20_000 });
  await main.getByRole('tab', { name: 'SSH' }).click();
  await main.getByLabel('Use SSH tunnel').check();
  await expect(main.locator('.db-route')).toContainText('The way:');
  // an SSH server left empty is said in words, before the hub is asked
  await main.getByRole('button', { name: 'Test tunnel configuration' }).click();
  await expect(main.locator('.db-test-err')).toHaveText(/SSH tunnel: fill in the host and user name of the SSH server/);
  await shot(page, 'wizard-ssh');
  await main.getByLabel('Use SSH tunnel').uncheck();
  await main.getByRole('button', { name: 'Next ›' }).click();

  const details = page.getByRole('dialog', { name: 'Connection details' });
  await details.getByLabel('Connection name').fill('wizard-pg');
  await details.getByRole('radio', { name: /Production/ }).click();
  await expect(details.getByLabel('Read-only connection')).toBeChecked();
  await shot(page, 'wizard-details');
  await details.getByRole('button', { name: 'Finish' }).click();
  await expect(details).toBeHidden();

  // the connection is the hub's, and its password never comes back
  const list = await hub.call('GET', `/api/projects/${p.id}/dbs`);
  const c = list.connections.find((x: { name: string }) => x.name === 'wizard-pg');
  expect(c).toMatchObject({ env: 'production', hasPassword: true, security: { readOnly: true } });
  expect(JSON.stringify(list)).not.toContain(PG_PW);

  // the new connection is chosen and unfolded already
  await expect(ws.getByRole('button', { name: /^wizard-pg/ })).toHaveAttribute('aria-expanded', 'true');
  await ws.getByRole('tree', { name: 'wizard-pg schema' }).getByRole('button', { name: /^orders/ }).click();
  const tab = obj(page);
  await expect(tab.locator('.db-foot')).toContainText('Read-only connection', { timeout: 15_000 });
  await expect(tab.getByRole('button', { name: 'Row', exact: true })).toHaveCount(0);
});

test('SQLite: a file of This PC through the wizard, a Laravel enum as a list, an edit saved', async ({ page, hub }, info) => {
  test.skip(info.project.name === 'phone', 'desktop');
  test.setTimeout(90_000);
  let cli = true;
  try {
    execFileSync('sqlite3', ['-version']);
  } catch {
    cli = false;
  }
  test.skip(!cli, 'sqlite3 makes the file');
  const file = info.outputPath('shop.sqlite');
  // as Laravel's migrations write an enum() on SQLite
  execFileSync('sqlite3', [
    file,
    `CREATE TABLE "orders" ("id" integer primary key autoincrement not null, "status" varchar check ("status" in ('pending', 'paid')) not null default 'pending', "total" numeric not null, "paid_at" datetime);
     INSERT INTO orders (status, total, paid_at) VALUES ('pending', 12.5, NULL), ('paid', 99, '2026-12-07 14:05:32');`,
  ]);
  const p = await hub.project('DB sqlite');
  const ws = await openDatabases(page, p.id);
  await ws.getByRole('button', { name: 'New connection' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Select your database' });
  await dlg.getByRole('option', { name: /SQLite/ }).click();
  await dlg.getByRole('button', { name: 'Next ›' }).click();
  const main = page.getByRole('dialog', { name: 'Connection settings' });
  await expect(main.getByRole('radio', { name: 'This computer' })).toBeChecked();
  await main.getByLabel('Database file').fill(file);
  await shot(page, 'sqlite-file');
  await main.getByRole('button', { name: 'Test connection…' }).click();
  await expect(main.locator('.db-test-ok')).toContainText(/Connected · SQLite 3/, { timeout: 20_000 });
  await main.getByRole('button', { name: 'Next ›' }).click();
  const details = page.getByRole('dialog', { name: 'Connection details' });
  await details.getByLabel('Connection name').fill('lite');
  await details.getByRole('button', { name: 'Finish' }).click();
  await expect(details).toBeHidden();

  await ws.getByRole('tree', { name: 'lite schema' }).getByRole('button', { name: /^orders/ }).click({ timeout: 20_000 });
  const tab = obj(page);
  const foot = tab.locator('.db-foot');
  const grid = tab.getByRole('grid', { name: 'orders rows' });
  await expect(foot).toContainText('of 2', { timeout: 15_000 });
  const cols = await grid.locator('.db-grid-th').evaluateAll((ths) => ths.map((th) => th.querySelector('.db-grid-th-name')?.textContent?.trim() ?? ''));
  await grid.locator('.db-grid-row').first().locator('.db-grid-td').nth(cols.indexOf('status')).dblclick();
  const list = page.getByRole('listbox', { name: /status/ });
  await expect(list.getByRole('option')).toHaveText(['pending', 'paid']);
  await list.getByRole('option', { name: 'paid' }).click();
  await shot(page, 'sqlite-table');
  await foot.getByRole('button', { name: 'Review SQL' }).click();
  const review = page.getByRole('dialog', { name: 'What Save runs' });
  await expect(review).toContainText(/UPDATE "main"."orders" SET "status" = 'paid' WHERE "id" = 1/);
  await review.getByRole('button', { name: 'Save' }).click();
  await expect(review).toBeHidden();
  await expect(foot).not.toContainText('change');
  expect(execFileSync('sqlite3', [file, 'SELECT status FROM orders ORDER BY id'], { encoding: 'utf8' }).trim()).toBe('paid\npaid');

  // the query it ran, a filter's value written in, to copy
  await grid.locator('.db-grid-row').first().locator('.db-grid-td').nth(cols.indexOf('status')).click({ button: 'right' });
  await page.getByRole('menuitem', { name: "status = 'paid'" }).click();
  const ran = tab.getByRole('region', { name: 'Executed query' });
  await expect(ran).toContainText(`SELECT * FROM "main"."orders" WHERE "status" = 'paid'`);
  await ran.getByRole('button', { name: 'Executed query' }).click();
  await expect(ran.locator('.db-query-facts')).toContainText('Rows in all');
  await expect(ran.locator('.db-query-count')).toContainText(`SELECT COUNT(*) FROM "main"."orders" WHERE "status" = 'paid'`);
  await shot(page, 'sqlite-query');
  await ran.getByRole('button', { name: 'Executed query' }).click();
});

test('Redis: keys by prefix, a hash, the console', async ({ page, hub }, info) => {
  test.skip(info.project.name === 'phone', 'desktop');
  test.setTimeout(60_000);
  const p = await hub.project('DB redis');
  await hub.call('POST', `/api/projects/${p.id}/dbs`, { connection: { name: 'cache', driver: 'redis', env: 'local', host: '127.0.0.1', port: redisPort, reach: { kind: 'direct' } }, secrets: {} });
  const ws = await openDatabases(page, p.id);
  await ws.getByRole('button', { name: /^cache/ }).click();
  const keys = obj(page).getByRole('tree', { name: 'Keys' });
  await expect(keys.getByRole('button', { name: /session:\s*2/ })).toBeVisible({ timeout: 15_000 });
  await keys.getByRole('button', { name: /session:/ }).click();
  await keys.getByRole('button', { name: /a1/ }).click();
  const detail = obj(page).locator('.db-keydetail');
  await expect(detail).toContainText('session:a1');
  await expect(detail.locator('.db-ktable')).toContainText('admin');

  await obj(page).getByLabel('Redis command').fill('HGET session:a1 role');
  await obj(page).getByLabel('Redis command').press('Enter');
  await expect(obj(page).locator('.db-console-out')).toContainText('admin');
  await shot(page, 'redis');
});

test('SmartDB shows its queries and its answer, also where scrolling returns a promise', async ({ page, hub }, info) => {
  test.skip(info.project.name === 'phone', 'desktop');
  test.setTimeout(60_000);
  // newer Chrome's scrollIntoView returns a promise: an effect that returned it was called as its
  // cleanup and stopped the tab ("Databases stopped: l is not a function")
  await page.addInitScript(() => {
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element, ...a: Parameters<typeof orig>) {
      orig.apply(this, a);
      return Promise.resolve() as unknown as void;
    };
  });
  // the hub's side of SmartDB runs the owner's agent CLI, never in a test: its events come from here
  let events: import('@playwright/test').WebSocketRoute | null = null;
  await page.routeWebSocket(/\/api\/events/, (ws) => {
    ws.connectToServer();
    events = ws;
  });
  await page.route('**/api/dbs/*/ai/chat', (r) => r.fulfill({ status: 202, json: { run: 'r_e2e', jobId: 'j_e2e' } }));
  const p = await hub.project('DB smart');
  const c = await pgConnection(hub, p.id, 'smart-pg');
  const ws = await openDatabases(page, p.id);
  await ws.getByRole('button', { name: /^smart-pg/ }).click();
  await ws.getByRole('tree', { name: 'smart-pg schema' }).getByRole('button', { name: /^orders/ }).click();
  await obj(page).getByRole('button', { name: 'SmartDB', exact: true }).first().click();
  const smart = obj(page).getByRole('complementary', { name: 'SmartDB' });
  await smart.getByLabel('Ask SmartDB').fill('berapa order paid?');
  await smart.getByLabel('Ask SmartDB').press('Enter');
  await expect(smart.locator('.db-thinking')).toBeVisible();
  const send = (m: object) => events!.send(JSON.stringify(m));
  send({ type: 'dbAgentCall', run: 'r_e2e', connectionId: c.id, sql: "SELECT count(*) AS n FROM orders WHERE status = 'paid'", ms: 2, columns: [{ name: 'n' }], rows: [[84]], total: 1 });
  await expect(smart.locator('.db-call')).toContainText('84');
  send({ type: 'dbChat', run: 'r_e2e', connectionId: c.id, text: 'Ada 84 order paid.\n\n```sql\nSELECT count(*) FROM orders;\n```' });
  await expect(smart.locator('.db-answer')).toContainText('Ada 84 order paid.');
  await expect(page.locator('.tool-tab-msg[role="alert"]')).toHaveCount(0);
  // its SQL opens as a query
  await smart.getByRole('button', { name: 'Open as query' }).click();
  await expect(obj(page).locator('.db-sql')).toBeVisible();
});

test('a Database card on the board, kept to one connection', async ({ page, hub }, info) => {
  test.skip(info.project.name === 'phone', 'desktop');
  test.setTimeout(60_000);
  const p = await hub.project('DB card');
  const c = await pgConnection(hub, p.id, 'card-pg');
  await hub.ops(p.wid, [{ op: 'put', node: { id: 'n_dbc0000001', kind: 'database', x: 0, y: 0, w: 1180, h: 720, data: { title: 'card-pg', connectionId: c.id } } }]);
  await page.goto(`/p/${p.id}/w/${p.wid}?card=n_dbc0000001`);
  const card = page.locator('.react-flow__node[data-id="n_dbc0000001"]');
  await expect(card.locator('.tile-database')).toBeVisible();
  // kept to its connection: the tables on the left, one opens beside them
  await card.getByRole('navigation', { name: 'card-pg tables' }).getByRole('button', { name: /^customers/ }).click({ timeout: 20_000 });
  await expect(card.locator('.db-foot')).toContainText('of 40', { timeout: 15_000 });
  await shot(page, 'card');
});

test('a phone: the connections as cards, a table as a list, a row as a sheet', async ({ page, hub }, info) => {
  test.skip(info.project.name !== 'phone', 'a phone');
  test.setTimeout(60_000);
  const p = await hub.project('DB phone');
  await pgConnection(hub, p.id, 'phone-pg');
  const ws = await openDatabases(page, p.id);
  await ws.getByRole('button', { name: /^phone-pg/ }).click();
  await ws.getByRole('tree', { name: 'phone-pg schema' }).getByRole('button', { name: /^orders/ }).click();
  await expect(obj(page).locator('.db-foot')).toContainText('of 250', { timeout: 15_000 });
  await expect(obj(page).locator('.db-rowcard')).toHaveCount(100);
  await obj(page).locator('.db-rowcard').first().click();
  await expect(page.getByRole('dialog', { name: /^Row 1/ })).toBeVisible();
  await expect(page.getByRole('dialog', { name: /^Row 1/ }).getByRole('button', { name: 'Copy JSON' })).toBeVisible();
  const vw = page.viewportSize()!.width;
  const b = (await obj(page).boundingBox())!;
  expect(b.x + b.width).toBeLessThanOrEqual(vw + 1);
  await shot(page, 'phone');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: /^Row 1/ })).toBeHidden();

  // a long press picks a row, a tap more; the picked ones as records, then marked to go
  const cards = obj(page).locator('.db-rowcard');
  await cards.nth(0).dispatchEvent('contextmenu');
  const pickbar = obj(page).getByRole('toolbar', { name: 'Picked rows', exact: true });
  await expect(pickbar).toContainText('1 picked');
  await cards.nth(1).tap();
  await expect(pickbar).toContainText('2 picked');
  await expect(cards.nth(1)).toHaveAttribute('aria-pressed', 'true');
  const acts = obj(page).getByRole('toolbar', { name: 'Actions on the picked rows' });
  await shot(page, 'phone-picked');
  await acts.getByRole('button', { name: 'Record' }).tap();
  const sheet = page.getByRole('dialog', { name: /^Row/ });
  await expect(sheet).toContainText('1 / 2');
  await sheet.getByRole('button', { name: 'Next row' }).tap();
  await expect(sheet).toContainText('2 / 2');
  await page.keyboard.press('Escape');
  await acts.getByRole('button', { name: 'Delete' }).tap();
  await expect(obj(page).locator('.db-rowcard.is-del')).toHaveCount(2);
  await expect(obj(page).locator('.db-foot')).toContainText('2 changes');
  await pickbar.getByRole('button', { name: 'Clear the picked rows' }).tap();
  await expect(pickbar).toBeHidden();
});

test('a tablet: rows for a finger, a tap edits, a long press gives the menu, the row as a drawer', async ({ page, hub }, info) => {
  test.skip(info.project.name !== 'tablet-landscape', 'a tablet');
  test.setTimeout(90_000);
  const db = freshShop();
  psql(db, `CREATE TABLE tags (id serial PRIMARY KEY, name varchar(20) NOT NULL, level int); INSERT INTO tags (name, level) VALUES ('a', 1), ('b', 2), ('c', 3), ('d', 4);`);
  const p = await hub.project('DB tablet');
  await pgConnection(hub, p.id, 'tab-pg', db);
  const ws = await openDatabases(page, p.id);
  await ws.getByRole('button', { name: /^tab-pg/ }).tap();
  await ws.getByRole('tree', { name: 'tab-pg schema' }).getByRole('button', { name: /^tags/ }).tap({ timeout: 20_000 });
  const tab = obj(page);
  const foot = tab.locator('.db-foot');
  const grid = tab.getByRole('grid', { name: 'tags rows' });
  await expect(foot).toContainText('of 4', { timeout: 15_000 });
  // narrow, the rows are a list as on a phone; with the side view closed, a grid for a finger
  await expect(tab.locator('.db-rowcard')).toHaveCount(4);
  await page.getByRole('navigation', { name: 'Views' }).getByRole('button', { name: 'Databases', exact: true }).tap();
  await grid.locator('.db-grid-th-btn').first().tap();
  await expect(grid.locator('.db-grid-th').first()).toHaveAttribute('aria-sort', 'ascending');
  await expect(grid).toHaveClass(/is-touch/);
  expect(Math.round((await grid.locator('.db-grid-row').first().boundingBox())!.height)).toBeGreaterThanOrEqual(36);
  const cols = await grid.locator('.db-grid-th').evaluateAll((ths) => ths.map((th) => (th.querySelector('.db-grid-th-name')?.textContent ?? '').replace(/[↑↓]/g, '').trim()));
  const cell = (row: number, col: string) => grid.locator('.db-grid-row').nth(row - 1).locator('.db-grid-td').nth(cols.indexOf(col));

  // the column menu's button shows without a hover
  await grid.getByRole('button', { name: 'Menu of name' }).tap();
  await expect(page.getByRole('menuitem', { name: 'Hide the column' })).toBeVisible();
  await page.keyboard.press('Escape');

  // a tap on the current cell edits it
  await cell(3, 'name').tap();
  await cell(3, 'name').tap();
  await expect(grid.getByRole('textbox', { name: /^name/ })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('cc');
  await page.keyboard.press('Enter');
  await expect(cell(3, 'name')).toHaveText('cc');

  // row numbers tapped add up
  await grid.getByRole('button', { name: 'Row 1', exact: true }).tap();
  await grid.getByRole('button', { name: 'Row 2', exact: true }).tap();
  await expect(tab.getByRole('toolbar', { name: 'Picked rows' })).toContainText('2 rows picked');
  await shot(page, 'tablet-picked');

  // a long press: the cell's menu; the row opens as a drawer that steps with ◀ ▶
  const box = (await cell(4, 'level').boundingBox())!;
  await cell(4, 'level').dispatchEvent('pointerdown', { pointerType: 'touch', isPrimary: true, clientX: box.x + 10, clientY: box.y + 10, bubbles: true });
  await expect(page.getByRole('menu', { name: 'Cell actions' })).toBeVisible();
  await cell(4, 'level').dispatchEvent('pointerup', { pointerType: 'touch', isPrimary: true, clientX: box.x + 10, clientY: box.y + 10, bubbles: true });
  await page.getByRole('menuitem', { name: 'Open the row' }).tap();
  const drawer = tab.getByRole('complementary', { name: 'The row' });
  await expect(drawer).toContainText('Row 4');
  expect(await drawer.evaluate((el) => getComputedStyle(el).position)).toBe('absolute');
  await drawer.getByRole('button', { name: 'Previous row' }).tap();
  await expect(drawer).toContainText('Row 3');
  await expect(drawer.getByLabel(/^name/)).toHaveValue('cc');
  await shot(page, 'tablet-drawer');
});

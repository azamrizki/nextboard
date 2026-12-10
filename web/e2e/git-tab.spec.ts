import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test, type Hub } from './hub';

// The Git tab of the Code view (docs/API-studio.md §3.9), a client laid out like Fork in place of
// the old Commit graph tab: the commits on their lanes with their branches, a commit's files, one
// line staged on its own and committed, a branch made from a commit's menu, a merge that stops on
// a conflict settled with Take all theirs, and on a phone a commit's details full screen, from a
// saved Commit graph tab that now opens as the Git tab.

const SHOTS = process.env.GIT_TAB_SHOTS || join(homedir(), '.nextboard-agents', 'p_ab12cd34ef', 'data', 'git-shots');

/** A project whose folder is a repository: main with three commits, feature/x and clash with one more each. */
async function repo(hub: Hub, name: string) {
  const p = await hub.project(name);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: p.path, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Aruna Putri');
  git('config', 'user.email', 'aruna@example.com');
  writeFileSync(join(p.path, 'README.md'), '# Shop\n\nThe shop.\n');
  git('add', '-A');
  git('commit', '-qm', 'chore: first commit');
  // a branch that will clash with main on the README
  git('switch', '-q', '-c', 'clash');
  writeFileSync(join(p.path, 'README.md'), '# Shop\n\nTheir shop.\n');
  git('commit', '-qam', 'docs: their readme');
  git('switch', '-q', 'main');
  const lines = Array.from({ length: 30 }, (_, i) => `export const v${i + 1} = ${i + 1};`);
  writeFileSync(join(p.path, 'app.ts'), `${lines.join('\n')}\n`);
  git('add', '-A');
  git('commit', '-qm', 'feat: add the api');
  git('switch', '-q', '-c', 'feature/x');
  writeFileSync(join(p.path, 'x.txt'), 'x\n');
  git('add', '-A');
  git('commit', '-qm', 'feat(x): add the x file');
  git('switch', '-q', 'main');
  writeFileSync(join(p.path, 'notes.md'), 'notes\n');
  git('add', '-A');
  git('commit', '-qm', 'docs: add notes');
  return { ...p, git };
}

const shot = async (page: Page, name: string) => {
  if (!process.env.GIT_TAB_SHOTS) return;
  mkdirSync(SHOTS, { recursive: true, mode: 0o700 });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};

test('the Git tab: commits and branches, a commit’s files, one line staged, a branch from the menu, a conflict settled', async ({ page, hub }, info) => {
  test.skip(info.project.name !== 'dark' && info.project.name !== 'light', 'a desktop; the phone has its own test');
  test.slow();
  const p = await repo(hub, 'Git Tab');
  await page.goto(`/p/${p.id}/code`);
  await expect(page.locator('.cv-bar')).toBeVisible({ timeout: 20_000 });

  // the palette's Git: Open All Commits (it was Open Commit Graph)
  await page.keyboard.press('Control+Shift+P');
  const palette = page.locator('.wb-palette').getByRole('combobox');
  await expect(palette).toBeFocused();
  await palette.fill('>Git: Open All Commits');
  await expect(page.getByRole('option', { name: /Git: Open All Commits/ })).toBeVisible();
  await page.keyboard.press('Enter');
  const tab = page.locator('.gt-root');
  await expect(tab).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.wb-tab', { hasText: 'Git' })).toBeVisible();
  // room for the refs beside the list: the lead's side bar closed
  const lead = page.getByRole('button', { name: /Toggle the lead and agents side bar/ });
  if ((await lead.getAttribute('aria-pressed')) === 'true') await lead.click();
  await expect(tab).not.toHaveClass(/is-narrow/);

  // the commits, with their branches on them
  const rows = tab.locator('.gt-crow[data-hash]');
  await expect(rows).toHaveCount(5, { timeout: 15_000 });
  const row = (subject: string) => rows.filter({ hasText: subject });
  await expect(row('docs: add notes').locator('.wb-ref', { hasText: 'main' })).toBeVisible();
  await expect(row('feat(x): add the x file').locator('.wb-ref', { hasText: 'feature/x' })).toBeVisible();
  await expect(row('docs: add notes')).toContainText('Aruna Putri');
  // the sidebar: the current branch first in bold, then the other
  const side = tab.getByRole('navigation', { name: 'Branches and views' });
  await expect(side.locator('.gt-side-row.is-current')).toHaveText(/main/);
  await expect(side.locator('[data-ref="branch:feature/x"]')).toBeVisible();

  // a commit picked: its files, and the diff of the first
  await row('feat(x): add the x file').click();
  const details = tab.locator('.gt-details');
  await expect(details.locator('.gt-subject')).toHaveText('feat(x): add the x file');
  await expect(details.getByRole('listitem').filter({ hasText: 'x.txt' })).toBeVisible();
  await expect(details.locator('.gt-diff-bar')).toContainText('x.txt');
  // ↓ moves to the next commit of the list
  const subjects = await rows.locator('.gt-csubject').allTextContents();
  await tab.locator('.gt-commits').press('ArrowDown');
  await expect(details.locator('.gt-subject')).toHaveText(subjects[subjects.indexOf('feat(x): add the x file') + 1]);
  await shot(page, `tab-${info.project.name}`);

  // a branch from a commit's menu, not checked out
  await row('chore: first commit').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Create Branch Here…' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Branch name' }).fill('topic/from-menu');
  await dialog.getByRole('checkbox', { name: 'Check it out' }).uncheck();
  await dialog.getByRole('button', { name: 'Create branch' }).click();
  await expect(dialog).toBeHidden();
  await expect(side.locator('[data-ref="branch:topic/from-menu"]')).toBeVisible({ timeout: 15_000 });
  expect(p.git('rev-parse', 'topic/from-menu')).toBe(p.git('rev-list', '--max-parents=0', 'HEAD'));
  expect(p.git('branch', '--show-current')).toBe('main');

  // two lines added far apart: only the first is staged, then committed
  const app = readFileSync(join(p.path, 'app.ts'), 'utf8').split('\n');
  app.splice(1, 0, 'export const first = true;');
  app.splice(26, 0, 'export const second = true;');
  writeFileSync(join(p.path, 'app.ts'), app.join('\n'));
  await side.getByRole('button', { name: /Local Changes/ }).click();
  const unstaged = tab.getByRole('listbox', { name: 'Unstaged files' });
  await expect(unstaged.getByRole('option', { name: /app\.ts/ })).toBeVisible({ timeout: 15_000 });
  await unstaged.getByRole('option', { name: /app\.ts/ }).click();
  const hunks = tab.locator('.gt-hunks');
  await expect(hunks.locator('.gt-hunk')).toHaveCount(2);
  await hunks.locator('.gt-line.is-add', { hasText: 'export const first = true;' }).click();
  await hunks.getByRole('button', { name: 'Stage 1 line' }).click();
  await expect.poll(() => p.git('diff', '--cached', '--', 'app.ts')).toContain('+export const first = true;');
  expect(p.git('diff', '--cached', '--', 'app.ts')).not.toContain('second');
  await expect(tab.getByRole('listbox', { name: 'Staged files' }).getByRole('option', { name: /app\.ts/ })).toBeVisible();
  await shot(page, `changes-${info.project.name}`);
  await tab.getByRole('textbox', { name: 'Commit message' }).fill('feat: stage one line');
  await tab.locator('.gt-commit').getByRole('button', { name: /^Commit 1 file/ }).click();
  await expect.poll(() => p.git('log', '-1', '--format=%s')).toBe('feat: stage one line');
  expect(p.git('show', 'HEAD', '--', 'app.ts')).not.toContain('second');
  expect(p.git('diff', '--', 'app.ts')).toContain('+export const second = true;');

  // a merge that stops on a conflict, settled with Take all theirs
  writeFileSync(join(p.path, 'README.md'), '# Shop\n\nOur shop.\n');
  p.git('commit', '-qm', 'docs: our readme', '--', 'README.md');
  await side.getByRole('button', { name: /All Commits/ }).click();
  await expect(side.locator('[data-ref="branch:clash"]')).toBeVisible({ timeout: 15_000 });
  await side.locator('[data-ref="branch:clash"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Merge Into main/ }).click();
  await expect(dialog).toContainText('git merge clash');
  await dialog.getByRole('button', { name: 'Merge' }).click();
  await expect(tab.locator('.gt-banner')).toContainText('Merge in progress', { timeout: 15_000 });
  const resolver = tab.locator('.gt-resolver');
  await expect(resolver).toContainText('README.md');
  await expect(resolver.getByRole('region', { name: 'Theirs' })).toContainText('Their shop.');
  await shot(page, `conflict-${info.project.name}`);
  await resolver.getByRole('button', { name: 'Take all theirs' }).click();
  await expect(tab.locator('.gt-banner')).toContainText('no conflict left', { timeout: 15_000 });
  await tab.locator('.gt-banner').getByRole('button', { name: 'Continue' }).click();
  await expect(tab.locator('.gt-banner')).toHaveCount(0, { timeout: 15_000 });
  expect(readFileSync(join(p.path, 'README.md'), 'utf8')).toBe('# Shop\n\nTheir shop.\n');
  expect(p.git('log', '-1', '--format=%P').split(' ')).toHaveLength(2);
});

test('on a phone, a saved Commit graph tab opens as the Git tab, and a commit opens full screen', async ({ page, hub }, info) => {
  test.skip(info.project.name !== 'phone', 'a phone only');
  test.slow();
  const p = await repo(hub, 'Git Phone');
  // the Code view's saved state from before the Git tab: one Commit graph tab
  await page.addInitScript(
    ([key, state]) => {
      if (!localStorage.getItem(key)) localStorage.setItem(key, state);
    },
    [`nb.wb.${p.id}`, JSON.stringify({ v: 2, groups: [{ tabs: [{ path: '', preview: false, view: { kind: 'graph' } }], active: 'graph:x' }], activeGroup: 0 })],
  );
  await page.goto(`/p/${p.id}/code`);
  const tab = page.locator('.gt-root.is-phone');
  await expect(tab).toBeVisible({ timeout: 20_000 });
  await expect(tab.getByRole('radio', { name: 'History' })).toHaveAttribute('aria-checked', 'true');
  const rows = tab.locator('.gt-crow[data-hash]');
  await expect(rows).toHaveCount(5, { timeout: 15_000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(393);
  await shot(page, 'phone-history');

  await rows.filter({ hasText: 'feat(x): add the x file' }).click();
  await expect(tab.locator('.gt-phone-commit')).toBeVisible();
  await expect(tab.locator('.gt-phone-head')).toContainText('Commit');
  await expect(tab.locator('.gt-subject')).toHaveText('feat(x): add the x file');
  await expect(tab.getByRole('listitem').filter({ hasText: 'x.txt' })).toBeVisible();
  await shot(page, 'phone-commit');
  await tab.getByRole('button', { name: 'Back' }).click();
  await expect(rows.first()).toBeVisible();

  // Changes: the lists stacked
  await tab.getByRole('radio', { name: /Changes/ }).click();
  await expect(tab.getByRole('listbox', { name: 'Unstaged files' })).toBeVisible();
});

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './hub';

// Several files and folders at once in the code editor's tree (docs/API-studio.md §7.2): Ctrl and
// Shift choose them, a drag moves them into a folder or out to the root (asked first, unless the
// owner said not to, and undone with Undo), Delete puts them in the trash together.

const EDITOR = 'n_treemulti1';

test('the file tree: choose several, drag them in and out of a folder, undo, trash them together', async ({ page, hub }, info) => {
  test.skip(info.project.name !== 'dark' && info.project.name !== 'light', 'desktop');
  test.setTimeout(90_000);
  const p = await hub.project('Tree');
  for (const f of ['a.ts', 'b.ts', 'c.ts']) writeFileSync(join(p.path, f), `export const ${f[0]} = 1;\n`);
  mkdirSync(join(p.path, 'docs'));
  writeFileSync(join(p.path, 'docs', 'readme.md'), '# docs\n');
  await hub.ops(p.wid, [{ op: 'put', node: { id: EDITOR, kind: 'editor', x: 0, y: 0, w: 1200, h: 720, data: {} } }]);
  await page.goto(`/p/${p.id}/w/${p.wid}?card=${EDITOR}`);
  const tree = page.getByRole('tree', { name: 'Project files' });
  await expect(tree).toBeVisible({ timeout: 20_000 });
  const item = (name: string) => tree.getByRole('treeitem', { name, exact: true });

  // a click, then Ctrl+click: two chosen
  await item('a.ts').click();
  await item('b.ts').click({ modifiers: ['ControlOrMeta'] });
  await expect(item('a.ts')).toHaveAttribute('aria-selected', 'true');
  await expect(item('b.ts')).toHaveAttribute('aria-selected', 'true');
  await expect(item('c.ts')).toHaveAttribute('aria-selected', 'false');

  // dragged onto a folder: asked, then moved, both
  await item('b.ts').dragTo(item('docs'));
  const ask = page.getByRole('dialog', { name: 'Move 2 items into docs?' });
  await expect(ask).toBeVisible();
  await expect(ask.getByRole('listitem')).toHaveText(['a.ts', 'b.ts']);
  await ask.getByRole('button', { name: 'Move' }).click();
  await expect.poll(() => existsSync(join(p.path, 'docs', 'a.ts')) && existsSync(join(p.path, 'docs', 'b.ts'))).toBe(true);
  expect(existsSync(join(p.path, 'a.ts'))).toBe(false);

  // Undo puts them back
  await page.locator('.toast').getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => existsSync(join(p.path, 'a.ts')) && existsSync(join(p.path, 'b.ts'))).toBe(true);
  expect(existsSync(join(p.path, 'docs', 'a.ts'))).toBe(false);

  // out of its folder to the root, without being asked again
  await item('docs').click();
  await expect(item('readme.md')).toBeVisible();
  const box = (await tree.boundingBox())!;
  await item('readme.md').dragTo(tree, { targetPosition: { x: box.width / 2, y: box.height - 20 } });
  const ask2 = page.getByRole('dialog', { name: 'Move readme.md into the root?' }).or(page.getByRole('dialog', { name: /^Move readme\.md into/ }));
  await expect(ask2).toBeVisible();
  await ask2.getByLabel('Don’t ask again when I drag files').check();
  await ask2.getByRole('button', { name: 'Move' }).click();
  await expect.poll(() => existsSync(join(p.path, 'readme.md'))).toBe(true);
  await item('c.ts').dragTo(item('docs'));
  await expect.poll(() => existsSync(join(p.path, 'docs', 'c.ts'))).toBe(true);
  await expect(page.getByRole('dialog', { name: /^Move / })).toHaveCount(0);

  // Shift+click takes a range; Delete puts them in the trash together
  await item('a.ts').click();
  await item('b.ts').click({ modifiers: ['Shift'] });
  await expect(item('a.ts')).toHaveAttribute('aria-selected', 'true');
  await expect(item('b.ts')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Delete');
  const trash = page.getByRole('dialog', { name: 'Move 2 items to the trash?' });
  await trash.getByRole('button', { name: 'Move to trash' }).click();
  await expect.poll(() => existsSync(join(p.path, 'a.ts')) || existsSync(join(p.path, 'b.ts'))).toBe(false);
  await expect(item('a.ts')).toHaveCount(0);
});

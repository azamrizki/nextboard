import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './hub';

// What the code editor's tree hides (docs/API-studio.md §7): only what git ignores, and `.git`
// always. Dot folders such as .agents show; the eye button shows the ignored ones, dimmed.

const EDITOR = 'n_treeignore';

test('the file tree hides only what git ignores, and .git always', async ({ page, hub }, info) => {
  test.skip(info.project.name !== 'dark' && info.project.name !== 'light', 'desktop');
  const p = await hub.project('Ignored');
  execFileSync('git', ['-C', p.path, 'init', '-q']);
  mkdirSync(join(p.path, '.agents'));
  writeFileSync(join(p.path, '.agents', 'notes.md'), '# notes\n');
  mkdirSync(join(p.path, 'node_modules'));
  writeFileSync(join(p.path, '.env'), 'A=1\n');
  writeFileSync(join(p.path, '.gitignore'), 'node_modules/\n.env\n');
  writeFileSync(join(p.path, 'main.ts'), 'export {};\n');
  await hub.ops(p.wid, [{ op: 'put', node: { id: EDITOR, kind: 'editor', x: 0, y: 0, w: 1200, h: 720, data: {} } }]);
  await page.goto(`/p/${p.id}/w/${p.wid}?card=${EDITOR}`);
  const tree = page.getByRole('tree', { name: 'Project files' });
  await expect(tree).toBeVisible({ timeout: 20_000 });
  // a row's name may end with its git status letter (".gitignore U")
  const item = (name: string) => tree.getByRole('treeitem', { name: new RegExp(`^${name.replace(/\./g, '\\.')}( [A-Z])?$`) });

  for (const name of ['.agents', '.gitignore', 'main.ts']) await expect(item(name)).toBeVisible();
  for (const name of ['node_modules', '.env', '.git']) await expect(item(name)).toHaveCount(0);

  const eye = page.getByRole('button', { name: 'Show git-ignored files' });
  await expect(eye).toHaveAttribute('aria-pressed', 'false');
  await eye.click();
  await expect(eye).toHaveAttribute('aria-pressed', 'true');
  await expect(item('node_modules')).toBeVisible();
  await expect(item('.env')).toBeVisible();
  await expect(item('.git')).toHaveCount(0);
});

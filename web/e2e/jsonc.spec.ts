import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './hub';

// JSON with comments in the code editor (docs/API-studio.md §7.2): tsconfig.json and the other
// JSONC files may have comments and trailing commas, as VS Code reads them; a plain JSON file with
// a comment is still marked.

test('tsconfig.json with comments and trailing commas is not marked; package.json with a comment is', async ({ page, hub }, info) => {
  test.skip(info.project.name !== 'dark' && info.project.name !== 'light', 'desktop');
  const p = await hub.project('Jsonc');
  writeFileSync(
    join(p.path, 'tsconfig.json'),
    '{\n  "compilerOptions": {\n    /* Visit https://aka.ms/tsconfig */\n    "target": "ESNext", // emitted JavaScript\n    "lib": ["ESNext", "DOM",],\n  },\n}\n',
  );
  writeFileSync(join(p.path, 'package.json'), '{\n  // not allowed here\n  "name": "jsonc"\n}\n');
  await hub.ops(p.wid, [{ op: 'put', node: { id: 'n_jsonc00001', kind: 'editor', x: 0, y: 0, w: 1200, h: 720, data: {} } }]);
  await page.goto(`/p/${p.id}/w/${p.wid}?card=n_jsonc00001`);
  await expect(page.locator('.wb')).toBeVisible({ timeout: 20_000 });
  const side = page.locator('.wb-side');
  const marks = page.locator('.monaco-editor .squiggly-error, .monaco-editor .squiggly-warning');

  // the control: a comment in package.json is marked
  await side.getByRole('treeitem', { name: 'package.json' }).click();
  await expect(marks.first()).toBeVisible({ timeout: 15_000 });

  await side.getByRole('treeitem', { name: 'tsconfig.json' }).click();
  await expect(page.locator('.monaco-editor .view-line', { hasText: 'Visit https' })).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(marks).toHaveCount(0);
});

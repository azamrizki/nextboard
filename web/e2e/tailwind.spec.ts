import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './hub';

// Tailwind CSS in the code editor (docs/API-studio.md §7.3): a project that uses it gets the
// Tailwind CSS language server without its extension, and class names are suggested as one
// types inside class="…", also after a space. Needs the real server on this machine
// (npm install -g @tailwindcss/language-server); skipped without it.

const hasServer = (() => {
  try {
    execFileSync('sh', ['-c', 'command -v tailwindcss-language-server'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const EDITOR = 'n_tailwind01';

test('a Tailwind project: class names are suggested inside class="…", without the extension', async ({ page, hub }, info) => {
  test.skip(info.project.name !== 'dark' && info.project.name !== 'light', 'desktop');
  test.skip(!hasServer, 'no tailwindcss-language-server on this machine');
  test.setTimeout(90_000);
  const p = await hub.project('Wind');
  writeFileSync(join(p.path, 'package.json'), '{"name":"wind","devDependencies":{"tailwindcss":"4.1.0"}}\n');
  mkdirSync(join(p.path, 'src'));
  writeFileSync(join(p.path, 'src', 'app.css'), '@import "tailwindcss";\n');
  writeFileSync(join(p.path, 'index.html'), '<!doctype html>\n<div class="">hello</div>\n');
  const status = await hub.call('GET', `/api/projects/${p.id}/lsp`);
  expect(status.items.find((s: { id: string }) => s.id === 'tailwind')).toMatchObject({ available: true, extra: true, detected: true });

  await hub.ops(p.wid, [{ op: 'put', node: { id: EDITOR, kind: 'editor', x: 0, y: 0, w: 1200, h: 720, data: {} } }]);
  await page.goto(`/p/${p.id}/w/${p.wid}?card=${EDITOR}`);
  await expect(page.locator('.wb')).toBeVisible({ timeout: 20_000 });
  await page.locator('.wb-side').getByRole('treeitem', { name: 'index.html' }).click();
  await expect(page.locator('.wb-tab', { hasText: 'index.html' })).toBeVisible();
  const line = page.locator('.monaco-editor .view-line', { hasText: 'hello' });
  await line.click();
  // inside the quotes of class=""
  await page.keyboard.press('Home');
  for (let i = 0; i < 'class="'.length + 5; i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.type('bg-red-5', { delay: 60 });
  const suggest = page.locator('.suggest-widget');
  await expect(suggest.getByText('bg-red-500').first()).toBeVisible({ timeout: 30_000 });
  await suggest.locator('.monaco-list-row', { hasText: /^bg-red-500/ }).first().click();
  await expect(line).toContainText('class="bg-red-500"');
  // a space asks for the next one
  await page.keyboard.type(' text-', { delay: 60 });
  await expect(suggest.getByText(/^text-/).first()).toBeVisible({ timeout: 15_000 });
});

// The editor's own CSS service knows Tailwind's at-rules: @utility and @theme are no "Unknown at
// rule", while an at-rule that is really unknown still is. No language server needed.
test('Tailwind at-rules are no unknown at-rules in a stylesheet', async ({ page, hub }, info) => {
  test.skip(info.project.name !== 'dark' && info.project.name !== 'light', 'desktop');
  const p = await hub.project('WindCss');
  writeFileSync(join(p.path, 'app.css'), '@import "tailwindcss";\n@theme {\n  --color-brand: #4f46e5;\n}\n@utility scroll-fade {\n  mask: none;\n}\n');
  writeFileSync(join(p.path, 'bad.css'), '@bogus-rule x;\n');
  await hub.ops(p.wid, [{ op: 'put', node: { id: 'n_tailwind02', kind: 'editor', x: 0, y: 0, w: 1200, h: 720, data: {} } }]);
  await page.goto(`/p/${p.id}/w/${p.wid}?card=n_tailwind02`);
  await expect(page.locator('.wb')).toBeVisible({ timeout: 20_000 });
  const side = page.locator('.wb-side');
  // the control first: the service marks what it does not know
  await side.getByRole('treeitem', { name: 'bad.css' }).click();
  await expect(page.locator('.monaco-editor .squiggly-warning').first()).toBeVisible({ timeout: 15_000 });
  await side.getByRole('treeitem', { name: 'app.css' }).click();
  await expect(page.locator('.monaco-editor .view-line', { hasText: '@utility' })).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(page.locator('.monaco-editor .squiggly-warning, .monaco-editor .squiggly-error')).toHaveCount(0);
});

import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from './hub';

// What a NextCode chat makes usable (DESIGN.md §3.20, nextcode/rich.ts and Rich.tsx), on the fake
// CLI's "rich" turn: a shell block with Copy and Run in terminal, a path that opens its preview, a
// dev server with Preview, a ```mermaid diagram, a written Markdown file with its preview, the
// picture a Read gave and the one a tool gave (kept by the hub), and Copy on a reply.

const FAKE = fileURLToPath(new URL('./fake-nextcode.sh', import.meta.url));

test('a NextCode reply: copy, run, previews, pictures and a diagram, on the board and in the Code view', async ({ page, hub, context }, info) => {
  test.skip(info.project.name !== 'light' && info.project.name !== 'dark', 'desktop');
  test.setTimeout(150_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await hub.call('PATCH', '/api/settings', { agents: { paths: { local: { claude: FAKE } } } });
  const p = await hub.project('Rich');
  // the dev server the reply names, for its Preview
  const site = createServer((_req, res) => res.end('<!doctype html><title>app</title><p>app</p>'));
  await new Promise<void>((ok) => site.listen(0, '127.0.0.1', ok));
  writeFileSync(join(p.path, '.fake-port'), String((site.address() as AddressInfo).port));
  // the test hub's home has no .zshrc: zsh would ask its first-run questions instead of taking the typed text
  const zshrc = join(process.env.NEXTBOARD_E2E_ROOT!, 'home', '.zshrc');
  const madeRc = !existsSync(zshrc);
  if (madeRc) writeFileSync(zshrc, '# e2e\n');
  const s = await hub.call('POST', '/api/sessions', { agent: 'nextcode', workspaceId: p.wid });
  try {
    await expect.poll(async () => (await hub.call('GET', `/api/sessions/${s.id}`)).agentState, { timeout: 20_000 }).toBe('ready');
    await page.goto(`/p/${p.id}/w/${p.wid}`);
    const card = page.locator('.react-flow__node', { has: page.locator('.nc-chat') });
    const input = card.getByRole('combobox', { name: `Message to @${s.handle}` });
    await input.fill('rich');
    await input.press('Enter');
    const chat = card.locator('.nc-chat');
    await expect(chat.getByText('for the app.')).toBeVisible({ timeout: 15_000 });

    // the shell block: its language, Copy (what it says, nothing more) and Run in terminal
    const block = chat.locator('.nc-code[data-lang="bash"]');
    await expect(block.locator('.nc-code-lang')).toHaveText('bash');
    await block.getByRole('button', { name: 'Copy' }).click();
    await expect(block.locator('.nc-code-btn.is-copied')).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('cd web\nbun run build\n');

    // the diagram is drawn
    await expect(chat.locator('.nc-code.is-mermaid .nc-mermaid svg')).toBeVisible({ timeout: 20_000 });

    // the pictures: the one the agent read and the one a tool gave (both kept by the hub), the one in the reply (read from its folder)
    const loaded = (sel: string) => chat.locator(sel).first().evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0);
    const kept = chat.locator('.nc-pics img[src*="/nextcode/images/"]');
    await expect(kept).toHaveCount(2);
    for (const i of [0, 1]) await expect.poll(() => kept.nth(i).evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => loaded('img.nc-img'), { timeout: 15_000 }).toBe(true);
    // one opens large
    await chat.locator('img.nc-img').click();
    const box = page.getByRole('dialog', { name: 'shot' });
    await expect(box.locator('.nc-lightbox-body img')).toBeVisible();
    // the chat's pictures, in a row: the arrows step through them
    await expect(box.getByRole('group', { name: 'Pictures of this chat' }).getByRole('button')).toHaveCount(3);
    await page.keyboard.press('ArrowLeft');
    const stepped = page.getByRole('dialog', { name: /^toolu_s.*\.png$/ });
    await expect(stepped).toBeVisible();
    await expect(stepped.locator('.foot-help')).toContainText('2 / 3');
    await stepped.getByRole('button', { name: 'Close dialog' }).click();
    // a thumbnail is a small square, whatever the picture's shape
    const sq = await chat.locator('.nc-thumb').first().boundingBox();
    expect(sq && Math.round(sq.width) === Math.round(sq.height) && sq.width <= 160).toBe(true);

    // the written file: its rendered preview, from the card's head
    const file = chat.locator('.nc-file');
    await file.locator('.nc-thead').click();
    await expect(file.locator('.nc-file-md h1')).toHaveText('Deploy');

    // a path opens its preview, at its line
    await chat.locator('code.nc-path', { hasText: 'docs/DEPLOY.md:3' }).click();
    const prev = page.getByRole('dialog', { name: 'DEPLOY.md' });
    await expect(prev.locator('.nc-file-md h1')).toHaveText('Deploy');
    await prev.getByRole('radio', { name: 'Source' }).click();
    await expect(prev.locator('.nc-line.is-hl')).toContainText('Build it first.');
    await prev.getByRole('button', { name: 'Close dialog' }).click();

    // Copy on the reply: its Markdown as written
    await chat.locator('.nc-reply', { hasText: 'for the app.' }).hover();
    await chat.locator('.nc-reply', { hasText: 'for the app.' }).getByRole('button', { name: 'Copy this reply' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('```bash\ncd web\nbun run build\n```');

    // Preview: the dev server in a web tile beside the chat
    const webs = page.locator('.react-flow__node-web');
    const before = await webs.count();
    await chat.getByRole('button', { name: 'Preview', exact: true }).click();
    await expect(webs).toHaveCount(before + 1);

    // Run in terminal: a shell beside the chat, the commands typed in, not run
    await block.getByRole('button', { name: 'Run in terminal' }).click();
    await expect.poll(async () => ((await hub.call('GET', '/api/sessions')) as any[]).filter((x) => x.workspaceId === p.wid && x.id !== s.id).length, { timeout: 15_000 }).toBe(1);
    const shell = ((await hub.call('GET', '/api/sessions')) as any[]).find((x) => x.workspaceId === p.wid && x.id !== s.id);
    expect(shell.cwd).toBe(p.path);
    const term = page.locator('.react-flow__node', { has: page.locator('.xterm') }).last();
    await expect(term.locator('.xterm-rows')).toContainText('bun run build', { timeout: 15_000 });
    // nothing ran: no "web" folder to cd into was complained about
    await expect(term.locator('.xterm-rows')).not.toContainText('No such file');

    // the same chat in the Code view: Run in terminal opens a terminal there
    const code = await page.context().newPage();
    await code.setViewportSize({ width: 1600, height: 1000 });
    await code.goto(`/p/${p.id}/code`);
    await expect(code.locator('.wb.is-page')).toBeVisible({ timeout: 20_000 });
    const bar = code.locator('.wb-right.is-page');
    if (!(await bar.isVisible())) await code.getByRole('button', { name: /^Toggle the lead and agents side bar/ }).click();
    await bar.getByRole('tab', { name: /^Agents/ }).click();
    await bar.locator('.wb-agent-row', { hasText: `@${s.handle}` }).getByRole('button', { name: `Open @${s.handle} as a tab` }).click();
    const tab = code.locator('.wb-pane-tab .nc-chat.is-tab');
    await expect(tab.locator('.nc-code[data-lang="bash"]')).toBeVisible({ timeout: 15_000 });
    await tab.locator('.nc-code[data-lang="bash"]').getByRole('button', { name: 'Run in terminal' }).click();
    await expect(code.locator('.wb-panel .xterm-rows').last()).toContainText('bun run build', { timeout: 15_000 });
    // and the file opens in its editor
    await tab.locator('.nc-file .nc-thead').click();
    await tab.locator('.nc-file').getByRole('button', { name: 'Open in Code view' }).click();
    await expect(code.getByRole('tab', { name: /DEPLOY\.md/ }).first()).toBeVisible({ timeout: 15_000 });
    await code.close();
  } finally {
    for (const x of (await hub.call('GET', '/api/sessions')) as any[]) if (x.workspaceId === p.wid) await hub.call('DELETE', `/api/sessions/${x.id}`);
    await hub.call('PATCH', '/api/settings', { agents: { paths: { local: { claude: null } } } });
    if (madeRc) rmSync(zshrc, { force: true });
    site.close();
  }
});

import { fileURLToPath } from 'node:url';
import { expect, test } from './hub';

// A NextCode chat's sub-agents as they work (DESIGN.md §3.20, mockups/nextcode-subagents), on the
// fake CLI's "subagents" turn: a Task whose Bash takes 4 s. The board card says it in its header
// and in a pill over the composer; the Code view tab in its toolbar and in a tray of chips; the
// card's row says what it does now, and how it ended.

const FAKE = fileURLToPath(new URL('./fake-nextcode.sh', import.meta.url));

test('a NextCode sub-agent at work: its row, the tray and the badges, on the board and in the Code view', async ({ page, hub }, info) => {
  test.skip(info.project.name !== 'light' && info.project.name !== 'dark', 'desktop');
  test.setTimeout(120_000);
  await hub.call('PATCH', '/api/settings', { agents: { paths: { local: { claude: FAKE } } } });
  const p = await hub.project('Subs');
  const s = await hub.call('POST', '/api/sessions', { agent: 'nextcode', workspaceId: p.wid });
  try {
    await expect.poll(async () => (await hub.call('GET', `/api/sessions/${s.id}`)).agentState, { timeout: 20_000 }).toBe('ready');
    await page.goto(`/p/${p.id}/w/${p.wid}`);
    const node = page.locator('.react-flow__node', { has: page.locator('.nc-chat') });
    const input = node.getByRole('combobox', { name: `Message to @${s.handle}` });
    await input.fill('subagents');
    await input.press('Enter');

    // while it works: the header's badge, the pill over the composer, the row with what it does now
    const chat = node.locator('.nc-chat');
    await expect(node.locator('.nc-sa-badge')).toHaveText('1', { timeout: 15_000 });
    const pill = chat.locator('.nc-sa-pill');
    await expect(pill).toContainText('1 sub-agent');
    const row = chat.locator('.nc-sa').first();
    await expect(row.locator('.nc-sa-name')).toContainText('Port select');
    await expect(row.locator('.nc-sa-now')).toContainText('Bash pnpm vitest run select');
    // the pill lists it; a pick opens its card
    await pill.click();
    const pop = page.getByRole('dialog', { name: 'Sub-agents' }).or(page.locator('.nc-sa-pop'));
    await pop.locator('.nc-sa-chip', { hasText: 'Port select' }).click();
    await expect(row).toHaveClass(/is-open/);

    // done: the row says so and how it ended; the badge goes
    await expect(row).toHaveClass(/is-done/, { timeout: 15_000 });
    await expect(row.locator('.nc-sa-now')).toContainText('Select ported, 4 tests pass.');
    await expect(node.locator('.nc-sa-badge')).toHaveCount(0);
    await expect(chat.getByText('The sub-agent is done.')).toBeVisible();

    // the Code view tab: the toolbar's badge and the tray of chips while it works
    const code = await page.context().newPage();
    await code.setViewportSize({ width: 1600, height: 1000 });
    await code.goto(`/p/${p.id}/code`);
    await expect(code.locator('.wb.is-page')).toBeVisible({ timeout: 20_000 });
    const bar = code.locator('.wb-right.is-page');
    if (!(await bar.isVisible())) await code.getByRole('button', { name: /^Toggle the lead and agents side bar/ }).click();
    await bar.getByRole('tab', { name: /^Agents/ }).click();
    await bar.locator('.wb-agent-row', { hasText: `@${s.handle}` }).getByRole('button', { name: `Open @${s.handle} as a tab` }).click();
    const tab = code.locator('.wb-pane-tab .nc-chat.is-tab');
    await expect(tab).toBeVisible({ timeout: 15_000 });
    const tabInput = tab.getByRole('combobox', { name: `Message to @${s.handle}` });
    await tabInput.fill('subagents');
    await tabInput.press('Enter');
    await expect(tab.locator('.nc-toolbar .nc-sa-badge')).toContainText('1 sub-agent working', { timeout: 15_000 });
    const tray = tab.getByRole('region', { name: 'Sub-agents' });
    await expect(tray.locator('.nc-sa-chip')).toHaveCount(1);
    await expect(tray.locator('.nc-sa-chip')).toContainText('Port select');
    // it goes a few seconds after the last one is done
    await expect(tab.getByText('The sub-agent is done.').last()).toBeVisible({ timeout: 15_000 });
    await expect(tray).toHaveCount(0, { timeout: 10_000 });
    await code.close();
  } finally {
    await hub.call('DELETE', `/api/sessions/${s.id}`);
    await hub.call('PATCH', '/api/settings', { agents: { paths: { local: { claude: null } } } });
  }
});

import type { Page } from '@playwright/test';
import { expect, test } from './hub';

// Right-click is the app's (lib/contextmenu.ts): the browser's own menu never opens, an area with
// a menu of its own keeps it, and anything else gets the app's menu. Shift + right-click with a
// mouse keeps the browser's. On a touch screen a long press opens the same menu as a sheet.

const touch = (name: string) => ['phone', 'tablet-portrait', 'tablet-landscape'].includes(name);

/** A contextmenu event on the element, as a right-click there: whether it was prevented. */
const fire = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, composed: true, clientX: r.left + Math.min(r.width / 2, 40), clientY: r.top + Math.min(r.height / 2, 12), button: 2, view: window });
    el.dispatchEvent(e);
    return e.defaultPrevented;
  });

async function closeMenu(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
}

test('every right-click opens the app menu, never the browser one', async ({ page, hub }, info) => {
  test.skip(touch(info.project.name), 'a mouse');
  const p = await hub.project('Ctx');
  await page.goto('/');
  await expect(page.locator(`[data-project="${p.id}"]`)).toBeVisible();

  // an empty part of the page: the page's menu
  expect(await fire(page, '.page-head h1')).toBe(true);
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: 'Reload' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Copy page link' })).toBeVisible();
  await closeMenu(page);

  // a project card: its own actions
  expect(await fire(page, `[data-project="${p.id}"] .project-open`)).toBe(true);
  await expect(menu.getByRole('menuitem', { name: 'Open in Code view' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Copy name' })).toBeVisible();
  await closeMenu(page);

  // a real right-click with the mouse; its Rename gives a text field
  const open = page.locator(`[data-project="${p.id}"] .project-open`);
  await open.scrollIntoViewIfNeeded();
  const box = (await open.boundingBox())!;
  await page.mouse.click(box.x + 10, box.y + box.height / 2, { button: 'right' });
  await expect(menu.getByRole('menuitem', { name: 'Copy name' })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Rename' }).click();

  // a text field: its edit menu
  const field = `[data-project="${p.id}"] input[data-rename]`;
  await expect(page.locator(field).first()).toBeVisible();
  expect(await fire(page, field)).toBe(true);
  await expect(menu.getByRole('menuitem', { name: 'Paste' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Undo' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Reload' })).toHaveCount(0);
  await closeMenu(page);

  // the board: the canvas keeps its own menu
  await page.goto(`/p/${p.id}/w/${p.wid}`);
  await expect(page.locator('.react-flow__pane')).toBeVisible();
  expect(await fire(page, '.react-flow__pane')).toBe(true);
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Reload' })).toHaveCount(0);
  await closeMenu(page);
});

test('Shift + right-click keeps the browser menu while the setting is on', async ({ page, hub }, info) => {
  test.skip(touch(info.project.name), 'a mouse');
  await hub.project('Shift');
  await page.goto('/');
  const h1 = page.locator('.page-head h1');
  await expect(h1).toBeVisible();
  await page.evaluate(() => {
    document.addEventListener('contextmenu', (e) => window.setTimeout(() => ((window as unknown as { prevented: boolean }).prevented = e.defaultPrevented)), true);
  });
  const prevented = () => page.evaluate(() => (window as unknown as { prevented?: boolean }).prevented);
  const box = (await h1.boundingBox())!;

  await page.keyboard.down('Shift');
  await page.mouse.click(box.x + 10, box.y + box.height / 2, { button: 'right' });
  await page.keyboard.up('Shift');
  await expect.poll(prevented).toBe(false);
  await expect(page.getByRole('menu')).toHaveCount(0);

  await page.mouse.click(box.x + 10, box.y + box.height / 2, { button: 'right' });
  await expect.poll(prevented).toBe(true);
  await expect(page.getByRole('menu').getByRole('menuitem', { name: 'Reload' })).toBeVisible();
});

test('a long press opens the app menu as a sheet', async ({ page, hub }, info) => {
  test.skip(!touch(info.project.name), 'touch screens');
  await hub.project('Press');
  await page.goto('/');
  const h1 = page.locator('.page-head h1');
  await expect(h1).toBeVisible();
  const box = (await h1.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 10, y: box.y + box.height / 2 }] });
  await page.waitForTimeout(700);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const sheet = page.locator('.menu-list.menu-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole('menuitem', { name: 'Reload' })).toBeVisible();
  // no shortcut hints on a touch screen
  await expect(sheet.locator('.menu-kbd')).toHaveCount(0);
  await expect(page.getByRole('menu')).toHaveCount(1);
});

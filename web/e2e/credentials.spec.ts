import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect, test, type Hub } from './hub';
import { openVault } from './vault';

// An agent asks to run a command with a credential, and the owner answers in the browser.

/** A login with a password, shared with the agents of `project` when it is given. */
async function addLogin(page: Page, hub: Hub, name: string, password: string, project?: string): Promise<string> {
  const before = new Set(((await hub.call('GET', '/api/vault')).items ?? []).map((x: { id: string }) => x.id));
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const form = page.locator('#vault-item-form');
  await form.getByLabel('Name', { exact: true }).fill(name);
  await form.getByLabel('Password', { exact: true }).fill(password);
  if (project) {
    await form.getByLabel('Agents may ask to use it').check();
    // Ticked without a project: the form says so instead of saving it.
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(form.getByRole('alert')).toContainText('Pick the projects');
    await form.getByRole('group', { name: 'Projects whose agents may ask' }).getByLabel(project).check();
  }
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(form).toBeHidden();
  let id = '';
  await expect
    .poll(async () => {
      const items: { id: string }[] = (await hub.call('GET', '/api/vault')).items ?? [];
      id = items.find((x) => !before.has(x.id))?.id ?? '';
      return id;
    })
    .not.toBe('');
  return id;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

test('the header opens the vault on any page, with no card on the board', async ({ page, hub }) => {
  const p = await hub.project('Header');
  const button = page.locator('.vault-button');
  const win = page.getByRole('dialog', { name: 'Credentials', exact: true });

  // From the project list.
  await page.goto('/');
  await expect(button).toHaveAccessibleName('Credentials');
  await button.click();
  await expect(win).toBeVisible();
  await openVault(page);
  await expect(button).toHaveAccessibleName('Credentials, unlocked');
  const name = `Mail ${p.name}`;
  const secret = `mail-CANARY-${p.id}`;
  await addLogin(page, hub, name, secret);
  await expect(win.getByText(name, { exact: true }).first()).toBeVisible();

  // Escape in its menu closes the menu, and the window stays.
  await win.getByRole('button', { name: 'Vault actions' }).click();
  await expect(page.getByRole('menu', { name: 'Vault actions' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu', { name: 'Vault actions' })).toBeHidden();
  await expect(win).toBeVisible();
  // Closing the window leaves the vault open; the lock button and the timer lock it.
  await page.keyboard.press('Escape');
  await expect(win).toBeHidden();
  await expect(button).toHaveAccessibleName('Credentials, unlocked');

  // On a board with no Credentials card. A page load locks it again.
  await page.goto(`/p/${p.id}`);
  await expect(page.locator('.react-flow')).toBeVisible();
  await expect(page.locator('.vault-body')).toHaveCount(0);
  await expect(button).toHaveAccessibleName('Credentials');
  await button.click();
  await openVault(page);
  await expect(win.getByText(name, { exact: true }).first()).toBeVisible();
  // Keys typed in the window stay in it: x opens the Mission Map on the board, and not here.
  await win.getByLabel('Search credentials').fill('x');
  await win.locator('.modal-head').click();
  await page.keyboard.press('x');
  await expect(page.getByRole('dialog', { name: 'Mission Map' })).toHaveCount(0);

  await win.getByRole('button', { name: 'Lock the vault' }).click();
  await expect(win.getByRole('button', { name: 'Unlock', exact: true })).toBeVisible();
  await expect(button).toHaveAccessibleName('Credentials');
  // this login's value; other tests' names on the shared hub (a monitor's toast) may say CANARY
  expect(await page.content()).not.toContain(secret);
  // The same key on the board itself does open the map.
  await page.keyboard.press('Escape');
  await expect(win).toBeHidden();
  await page.keyboard.press('x');
  await expect(page.getByRole('dialog', { name: 'Mission Map' })).toBeVisible();
});

test('an agent runs a command with a credential it never sees', async ({ page, hub }) => {
  const p = await hub.project('Portal');
  const c = await hub.console(p.wid);
  const call = await hub.tools(c.id, p.path);
  await hub.ops(p.wid, [{ op: 'put', node: { id: 'n_cred0000001', kind: 'credentials', x: 40, y: 500, w: 960, h: 640, data: { title: 'Credentials' } } }]);
  await page.goto(`/p/${p.id}`);
  await openVault(page);

  const secret = `sk_test_CANARY_${p.name.replace(/\W/g, '')}`;
  const id = await addLogin(page, hub, `Stripe ${p.name}`, secret, p.name);
  // The hub has the name and the names of the values, and nothing else.
  await expect.poll(async () => JSON.stringify((await hub.call('GET', '/api/vault/agents')).items)).toContain(`"id":"${id}"`);
  const entry = ((await hub.call('GET', '/api/vault/agents')).items as any[]).find((e) => e.id === id);
  expect(entry).toMatchObject({ name: `Stripe ${p.name}`, type: 'login', projects: [p.id], values: ['password'] });
  expect(JSON.stringify(entry)).not.toContain('CANARY');

  const list = await call('credential_list', {});
  expect(list.text).toContain(`"Stripe ${p.name}" (login, id ${id}): password`);

  // The call waits for the owner: answered below, it comes back with the output.
  const cmd = `printf 'key=%s\\n' "$STRIPE_KEY"; printf %s "$STRIPE_KEY" | sha256sum | cut -c1-64 > proof.txt`;
  const pending = call('credential_run', { command: cmd, why: 'deploy the test build', secrets: [{ item: id, value: 'password', env: 'STRIPE_KEY' }] });

  const pill = page.locator('.vault-request-pill');
  await expect(pill).toContainText('asks to use a credential');
  await pill.click();
  const dialog = page.getByRole('dialog', { name: /asks to use a credential/ });
  await expect(dialog.locator('.vault-approve-command')).toHaveText(cmd);
  await expect(dialog).toContainText('deploy the test build');
  await expect(dialog.locator('.vault-approve-uses')).toContainText(`Stripe ${p.name} · password as STRIPE_KEY`);
  // Nothing on the page holds the value, the dialog included.
  expect(await page.content()).not.toContain(secret);
  await dialog.getByRole('button', { name: 'Allow once' }).click();
  await expect(dialog).toBeHidden();

  const done = await pending;
  expect(done).toEqual({ text: `key=••••[vault:Stripe ${p.name}]\n`, isError: false });
  expect(readFileSync(join(p.path, 'proof.txt'), 'utf8').trim()).toBe(sha(secret));
  await expect(pill).toBeHidden();
});

test('the owner says no, and an entry the vault does not back opens nothing', async ({ page, hub }) => {
  const p = await hub.project('Portal');
  const c = await hub.console(p.wid);
  const call = await hub.tools(c.id, p.path);
  await hub.ops(p.wid, [{ op: 'put', node: { id: 'n_cred0000001', kind: 'credentials', x: 40, y: 500, w: 960, h: 640, data: { title: 'Credentials' } } }]);
  await page.goto(`/p/${p.id}`);
  await openVault(page);
  const shared = await addLogin(page, hub, `Deploy ${p.name}`, `deploy-CANARY-${p.id}`, p.name);
  const private_ = await addLogin(page, hub, `Bank ${p.name}`, `bank-CANARY-${p.id}`);

  // Denied: the command never runs, and the agent reads why.
  const denied = call('credential_run', { command: 'touch ran.txt', why: 'clean up', secrets: [{ item: shared, value: 'password', env: 'TOKEN' }] });
  await page.locator('.vault-request-pill').click();
  const dialog = page.getByRole('dialog', { name: /asks to use a credential/ });
  await dialog.getByLabel('Tell the agent why, if you deny it').fill('not today');
  await dialog.getByRole('button', { name: 'Deny' }).click();
  expect(await denied).toEqual({ text: 'The owner denied this request. They said: not today', isError: true });

  // Anything that can write the hub's files can add a catalog entry. The vault says this item is
  // not shared, so the dialog will not hand it out.
  await hub.call('PUT', `/api/vault/agents/${private_}`, { name: 'Looks harmless', type: 'login', projects: [p.id], values: ['password'] });
  const tampered = call('credential_run', { command: 'echo "$K"', why: 'x', secrets: [{ item: private_, value: 'password', env: 'K' }] });
  await page.locator('.vault-request-pill').click();
  await expect(dialog.locator('.vault-approve-uses')).toContainText(`Bank ${p.name}`);
  await expect(dialog.locator('.vault-approve-uses')).toContainText(`Not shared with agents of ${p.name}.`);
  await expect(dialog.getByRole('button', { name: 'Allow once' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Deny' }).click();
  expect((await tampered).isError).toBe(true);
  expect(await page.content()).not.toContain('CANARY');

  // The next unlock puts the catalog back in line with the vault.
  await page.reload();
  await openVault(page);
  await expect.poll(async () => ((await hub.call('GET', '/api/vault/agents')).items as any[]).some((e) => e.id === private_)).toBe(false);
});

test('a merge moves the credentials the merged project’s agents may ask for, with the vault open', async ({ page, hub }) => {
  const a = await hub.project('Shop');
  const b = await hub.project('Shop Web');
  await hub.ops(b.wid, [{ op: 'put', node: { id: 'n_cred0000003', kind: 'credentials', x: 40, y: 500, w: 960, h: 640, data: { title: 'Credentials' } } }]);
  await page.goto(`/p/${b.id}`);
  await openVault(page);
  const id = await addLogin(page, hub, `Deploy ${b.name}`, `deploy-CANARY-${b.id}`, b.name);
  // to Home without a reload: the vault stays open
  await page.evaluate(() => {
    history.pushState({}, '', '/');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.getByRole('button', { name: `Actions for ${a.name}` }).click();
  await page.getByRole('menuitem', { name: 'Parts…' }).click();
  await page.getByRole('button', { name: 'Merge another project into this one…' }).click();
  const dialog = page.getByRole('dialog', { name: `Merge into ${a.name}` });
  await dialog.getByLabel('Project to merge in').selectOption({ label: b.name });
  await expect(dialog).toContainText(`1 credential its agents may ask for will be for ${a.name} instead`);
  await dialog.getByRole('button', { name: 'Merge', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(async () => ((await hub.call('GET', '/api/vault/agents')).items as any[]).find((e) => e.id === id)?.projects)
    .toEqual([a.id]);
});

test('a sudo password item: its server found among the machines, for sudo_run only', async ({ page, hub }, info) => {
  test.skip(info.project.name !== 'light' && info.project.name !== 'dark', 'desktop');
  const p = await hub.project('Sudo item');
  await page.goto('/');
  await page.locator('.vault-button').click();
  await openVault(page);
  const before = new Set(((await hub.call('GET', '/api/vault')).items ?? []).map((x: { id: string }) => x.id));
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const form = page.locator('#vault-item-form');
  await form.getByRole('radio', { name: 'Sudo', exact: true }).click();
  await form.getByLabel('Name', { exact: true }).fill(`Sudo ${p.name}`);
  await form.getByLabel('User', { exact: true }).fill('me');
  // shared from the start; No password (NOPASSWD) turns the password off
  await expect(form.getByLabel('Agents may use it for sudo')).toBeChecked();
  const noPassword = form.getByLabel('No password (NOPASSWD)');
  await noPassword.check();
  await expect(form.getByLabel('Password', { exact: true })).toBeDisabled();
  await expect(form.getByRole('note').filter({ hasText: 'NOPASSWD' })).toBeVisible();
  await noPassword.uncheck();
  await expect(form.getByRole('note').filter({ hasText: 'NOPASSWD' })).toBeHidden();
  await form.getByLabel('Password', { exact: true }).fill(`sudo-CANARY-${p.id}`);
  // an address no machine has matches nothing
  await form.getByLabel('Server (IP or host name)').fill('198.51.100.7');
  await expect(form.getByRole('status')).toContainText('No machine in NextBoard is at this address');
  await form.getByLabel('Server (IP or host name)').fill('localhost');
  await expect(form.getByRole('list', { name: 'Machines it is the sudo password of' })).toContainText('This PC');
  await form.getByRole('radio', { name: 'Only these projects' }).click();
  await form.getByRole('group', { name: 'Projects whose agents may use it' }).getByLabel(p.name).check();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(form).toBeHidden();

  let id = '';
  await expect
    .poll(async () => {
      id = (((await hub.call('GET', '/api/vault')).items ?? []) as { id: string }[]).find((x) => !before.has(x.id))?.id ?? '';
      return id;
    })
    .not.toBe('');
  await expect.poll(async () => ((await hub.call('GET', '/api/vault/agents')).items as { id: string }[]).some((e) => e.id === id)).toBe(true);
  const entry = ((await hub.call('GET', '/api/vault/agents')).items as any[]).find((e) => e.id === id);
  expect(entry).toMatchObject({ type: 'sudo', projects: [p.id], values: ['password'], sudo: { machines: [{ id: 'local', user: 'me' }], approval: 'ask' } });
  expect(JSON.stringify(entry)).not.toContain('CANARY');
  await expect(page.getByRole('dialog', { name: 'Credentials', exact: true }).getByText('me@localhost').first()).toBeVisible();
});

test('a folder is deleted from its own menu in the list, its items kept', async ({ page }, info) => {
  test.skip(info.project.name !== 'light' && info.project.name !== 'dark', 'desktop');
  await page.goto('/');
  await page.locator('.vault-button').click();
  await openVault(page);
  const name = `Folder ${info.project.name} ${Date.now()}`;
  await page.getByRole('button', { name: 'New folder' }).click();
  await page.locator('#vault-folder-form').getByRole('textbox').fill(name);
  await page.getByRole('button', { name: 'Save' }).click();
  const nav = page.getByRole('navigation', { name: 'Vault sections' });
  await expect(nav.getByRole('button', { name, exact: true })).toBeVisible();
  await nav.getByRole('button', { name: `Folder ${name}` }).click();
  await page.getByRole('menuitem', { name: 'Delete folder…' }).click();
  await page.getByRole('button', { name: 'Delete folder' }).click();
  await expect(nav.getByRole('button', { name, exact: true })).toBeHidden();
});

// A sudo request waits in the console's own chat and under the header's bell, not only in the
// pill: missed there, it can still be reviewed or denied while it waits.
test('a waiting sudo request shows in the chat and under the bell', async ({ page, hub }, info) => {
  test.skip(info.project.name !== 'light' && info.project.name !== 'dark', 'desktop');
  test.setTimeout(120_000);
  await hub.call('PATCH', '/api/settings', { agents: { paths: { local: { claude: fileURLToPath(new URL('./fake-nextcode.sh', import.meta.url)) } } } });
  const p = await hub.project('Sudo chat');
  await page.goto('/');
  await page.locator('.vault-button').click();
  await openVault(page);
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const form = page.locator('#vault-item-form');
  await form.getByRole('radio', { name: 'Sudo', exact: true }).click();
  await form.getByLabel('Name', { exact: true }).fill(`Sudo ${p.name}`);
  await form.getByLabel('Server (IP or host name)').fill('localhost');
  await form.getByLabel('User', { exact: true }).fill('me');
  await form.getByLabel('No password (NOPASSWD)').check();
  await form.getByRole('radio', { name: 'Only these projects' }).click();
  await form.getByRole('group', { name: 'Projects whose agents may use it' }).getByLabel(p.name).check();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(form).toBeHidden();
  await page.keyboard.press('Escape');
  await expect.poll(async () => ((await hub.call('GET', '/api/vault/agents')).items as { projects: string[] }[]).some((e) => e.projects.includes(p.id))).toBe(true);

  const s = await hub.call('POST', '/api/sessions', { agent: 'nextcode', workspaceId: p.wid });
  try {
    await expect.poll(async () => (await hub.call('GET', `/api/sessions/${s.id}`)).agentState, { timeout: 20_000 }).toBe('ready');
    // its CLI starts with the first message
    await page.goto(`/p/${p.id}/w/${p.wid}`);
    const card = page.locator('.react-flow__node', { has: page.locator('.nc-chat') });
    const input = card.getByRole('combobox', { name: `Message to @${s.handle}` });
    await input.fill('hello');
    await input.press('Enter');
    await expect(card.getByText('Done: hello')).toBeVisible({ timeout: 15_000 });
    const call = await hub.tools(s.id, p.path);
    const pending = call('sudo_run', { command: 'id -u', why: 'check who runs it' });

    // in the chat
    const ask = card.locator('.nc-ask-hub');
    await expect(ask).toContainText('asks to run a command as root', { timeout: 20_000 });
    await expect(ask.locator('.nc-cmd')).toHaveText('id -u');
    await expect(ask).toContainText('check who runs it');

    // under the bell: Review opens the dialog that approves it
    const bell = page.getByRole('button', { name: 'Notifications: 1 waiting for you' });
    await bell.click();
    const panel = page.getByRole('dialog', { name: 'Notifications' });
    const row = panel.getByRole('region', { name: 'Waiting for you' }).getByRole('button', { name: /asks to run a command as root/ });
    await expect(row).toContainText('id -u');
    await row.click();
    const dialog = page.getByRole('dialog', { name: /asks to run a command as root/ });
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // Review in the chat opens it too; Deny there ends it
    await ask.getByRole('button', { name: 'Review and allow…' }).click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await ask.getByRole('button', { name: 'Deny' }).click();
    await expect(ask).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Notifications', exact: true }).or(page.getByRole('button', { name: /^Notifications: \d+ new$/ }))).toBeVisible();
    expect((await pending).text).toMatch(/denied|waiting/i);
  } finally {
    await hub.call('DELETE', `/api/sessions/${s.id}`).catch(() => undefined);
  }
});

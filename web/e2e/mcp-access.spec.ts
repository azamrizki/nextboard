import { createHash } from 'node:crypto';
import { expect, test } from './hub';

// MCP access (docs/API-mcp-access.md): NextBoard as an MCP server, a key made in Settings, and an
// app signing in with OAuth on the consent page.

async function mcp(base: string, token: string, method: string, params?: unknown) {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: r.status, body: r.status === 200 ? await r.json() : null };
}

const toolNames = (body: any): string[] => body.result.tools.map((t: any) => t.name);

test('a key made in Settings lets an MCP client in, until it is revoked', async ({ page, hub, baseURL }, info) => {
  await hub.call('PATCH', '/api/mcp-access', { enabled: false });
  const proj = await hub.project('MCP');
  await page.goto('/settings/mcp-access');
  const toggle = page.getByRole('switch', { name: 'Allow MCP clients' });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.access-url code').first()).toHaveText(`${baseURL}/mcp`);

  const name = `Phone ${info.project.name}`;
  await page.getByRole('button', { name: 'New key' }).click();
  const dialog = page.getByRole('dialog', { name: 'New MCP key' });
  await dialog.getByLabel('Name').fill(name);
  await dialog.getByRole('checkbox', { name: 'Git' }).check();
  await dialog.getByRole('button', { name: 'Create key' }).click();
  const shown = page.getByRole('dialog', { name: `Key for ${name}` });
  const key = (await shown.getByTestId('mcp-key').textContent())!;
  expect(key).toMatch(/^nbk_/);
  await shown.getByRole('radio', { name: 'mcp.json' }).click();
  await expect(shown.locator('.access-example pre')).toContainText(`Bearer ${key}`);
  await shown.getByRole('button', { name: 'Done' }).click();

  const list = await mcp(baseURL!, key, 'tools/list');
  expect(list.status).toBe(200);
  expect(toolNames(list.body)).toEqual(expect.arrayContaining(['git_status', 'git_push', 'list_projects']));
  expect(toolNames(list.body)).not.toContain('run_command');
  const call = await mcp(baseURL!, key, 'tools/call', { name: 'list_projects', arguments: {} });
  expect(JSON.parse(call.body.result.content[0].text).say).toContain(proj.name);

  const row = page.getByRole('listitem', { name });
  await expect(row.locator('.access-chip.is-off')).toHaveCount(3);
  await expect(page.locator('.access-call').first()).toContainText('list_projects');
  await expect(page.locator('.access-call').first()).toContainText(name);

  await row.getByRole('button', { name: `Revoke ${name}` }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Revoke' }).click();
  await expect(row).toContainText('revoked');
  expect((await mcp(baseURL!, key, 'ping')).status).toBe(401);
});

test('an app signs in with OAuth: the owner chooses on the consent page', async ({ page, hub, baseURL }, info) => {
  await hub.call('PATCH', '/api/mcp-access', { enabled: true });
  const redirect = 'http://127.0.0.1:9/callback';
  const reg = await (
    await fetch(`${baseURL}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [redirect], client_name: `Harness ${info.project.name}` }),
    })
  ).json();
  const verifier = 'v'.repeat(64);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: reg.client_id,
    redirect_uri: redirect,
    state: 'st-e2e',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'nextboard:read nextboard:agents nextboard:git',
    resource: `${baseURL}/mcp`,
  });
  let landed = '';
  await page.route('http://127.0.0.1:9/**', (route) => {
    landed = route.request().url();
    return route.fulfill({ body: 'ok', contentType: 'text/plain' });
  });
  await page.goto(`/oauth/authorize?${q}`);
  await expect(page).toHaveURL(/\/connect\/ar_/);
  await expect(page.getByRole('heading', { name: `Harness ${info.project.name} wants to control NextBoard` })).toBeVisible();
  await expect(page.locator('.alert.warning')).toContainText(redirect);
  const git = page.getByRole('checkbox', { name: 'Git' });
  await expect(git).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Commands' })).not.toBeChecked();
  await page.getByRole('checkbox', { name: 'Agents' }).uncheck();
  await page.getByRole('button', { name: 'Allow' }).click();
  await expect.poll(() => landed).toContain('code=');
  const back = new URL(landed);
  expect(back.searchParams.get('state')).toBe('st-e2e');

  const tok = await (
    await fetch(`${baseURL}/oauth/token`, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, client_id: reg.client_id, redirect_uri: redirect, code_verifier: verifier }),
    })
  ).json();
  expect(tok.scope).toBe('nextboard:read nextboard:git');
  const list = await mcp(baseURL!, tok.access_token, 'tools/list');
  expect(toolNames(list.body)).toContain('git_commit');
  expect(toolNames(list.body)).not.toContain('send_to_agent');

  await page.goto('/settings/mcp-access');
  await expect(page.getByRole('listitem', { name: `Harness ${info.project.name}` })).toContainText('OAuth');
});

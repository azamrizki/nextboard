import { fileURLToPath } from 'node:url';
import { expect, test } from './hub';

// The voice assistant, experimental (docs/API-voice.md): turned on in Settings › Voice, opened from the
// header, it runs the free pipeline engine. The browser's microphone is Chromium's fake one and
// its speech recognition a stand-in that hears nothing, so the turn is typed; the brain is the
// voice NextCode chat on the fake of Claude Code (fake-nextcode.sh), which answers "Done: …".

const FAKE = fileURLToPath(new URL('./fake-nextcode.sh', import.meta.url));

test.use({
  permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
});

test('the voice assistant: on in Settings, opened from the header, a typed turn answered by its chat', async ({ page, hub }, info) => {
  test.skip(info.project.name !== 'light' && info.project.name !== 'dark', 'desktop');
  test.setTimeout(90_000);
  await page.addInitScript(() => {
    // a recognizer that listens and hears nothing
    class Quiet extends EventTarget {
      continuous = false;
      interimResults = false;
      lang = '';
      maxAlternatives = 1;
      onresult = null;
      onerror = null;
      onend = null;
      onstart = null;
      onspeechstart = null;
      start() {}
      stop() {}
      abort() {}
    }
    Object.assign(window, { SpeechRecognition: Quiet, webkitSpeechRecognition: Quiet });
  });
  // the browser hears and speaks: no Whisper or Piper to install
  await hub.call('PATCH', '/api/settings', { agents: { paths: { local: { claude: FAKE } } }, voice: { assistant: false, listen: 'browser', speak: 'browser' } });
  const p = await hub.project('Voice');

  // off: no button; Settings › Voice turns it on
  await page.goto(`/p/${p.id}/w/${p.wid}`);
  await expect(page.locator('.react-flow')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Assistant (experimental)' })).toHaveCount(0);
  await page.goto('/settings/voice');
  const section = page.getByRole('region', { name: 'Voice assistant' });
  await expect(section).toBeVisible({ timeout: 20_000 });
  await expect(section.getByText('Experimental', { exact: true })).toBeVisible();
  await section.getByRole('switch', { name: 'Use the assistant' }).click();
  await expect(section.getByRole('radiogroup', { name: 'Engine' })).toBeVisible();
  await expect.poll(async () => (await hub.call('GET', '/api/settings')).voice.assistant).toBe(true);

  // the header button opens it
  await page.goto(`/p/${p.id}/w/${p.wid}`);
  await page.getByRole('button', { name: 'Assistant (experimental)' }).click();
  const panel = page.getByRole('dialog', { name: 'Assistant' });
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute('data-state', /listening|speaking|thinking/, { timeout: 20_000 });

  // a typed turn goes to the voice NextCode chat; its reply comes back in the conversation
  await panel.getByRole('button', { name: 'Type a message' }).click();
  const box = panel.getByRole('textbox', { name: 'Message to the assistant' });
  await box.fill('siapa yang butuh saya');
  await box.press('Enter');
  const log = panel.getByRole('log', { name: 'Conversation' });
  await expect(log).toContainText('siapa yang butuh saya');
  await expect(log).toContainText('Done:', { timeout: 30_000 });

  // the voice chat is on no board, in no project, and not among the running consoles
  const sessions = (await hub.call('GET', '/api/sessions')) as { agent: string; voice?: boolean; voiceProject?: string; projectId: string; workspaceId: string }[];
  const chats = sessions.filter((s) => s.agent === 'nextcode' && (s.projectId === p.id || s.voiceProject === p.id));
  expect(chats).toHaveLength(1);
  expect(chats[0]).toMatchObject({ voice: true, projectId: '', workspaceId: '' });
  await page.locator('.live-chip').click();
  const consoles = page.getByRole('dialog', { name: 'Consoles' });
  await expect(consoles).toBeVisible();
  await expect(consoles).not.toContainText('Voice assistant');
  await page.keyboard.press('Escape');

  // ending it closes the panel
  await panel.getByRole('button', { name: 'End the assistant' }).click();
  await expect(panel).toHaveCount(0);
});

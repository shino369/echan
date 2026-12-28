import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { wavFile } from '../src/voice/voice.js';
import { expect, test } from '@playwright/test';
import { launch, menuVoiceEnv } from './helpers.js';

test('the setup window relays consent and preview acceptance and displays worker failures', async () => {
  const { app } = await launch(menuVoiceEnv());
  try {
    const moduleURL = path.resolve('src/main/voice-setup-window.js');
    const window = app.waitForEvent('window', { timeout: 10000 });
    await app.evaluate((_e, url) => {
      const { showVoiceSetup } = process.getBuiltinModule('node:module').createRequire(url)(url);
      const { EventEmitter } = process.getBuiltinModule('node:events');
      const host = /** @type {any} */ (globalThis);
      host.replies = [];
      const child = (host.setupChild = Object.assign(new EventEmitter(), {
        connected: true,
        send: (/** @type {string} */ action) => host.replies.push(action),
      }));
      showVoiceSetup(child, true);
      child.emit('message', { type: 'confirm', text: 'English · KittenTTS 2' });
    }, moduleURL);
    const view = await window;
    const replies = () => app.evaluate(() => /** @type {any} */ (globalThis).replies);
    const send = (/** @type {object} */ message) =>
      app.evaluate(
        (_e, m) => /** @type {any} */ (globalThis).setupChild.emit('message', m),
        message
      );
    await view.getByRole('button', { name: 'Download & set up' }).click({ timeout: 5000 });
    await expect.poll(replies).toEqual(['continue']);
    await send({ type: 'progress', text: 'KittenTTS 2 · 47%' });
    await expect(view.locator('progress')).toHaveAttribute('value', '47');
    const audio = wavFile(Buffer.alloc(48000), 24000).toString('base64');
    await send({ type: 'sample', audio });
    await app.evaluate(({ BrowserWindow }) => {
      const dialog = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().endsWith('/voice-setup.html')
      );
      if (!dialog) throw Error('Missing setup dialog');
      dialog.webContents.once('media-started-playing', () => {
        /** @type {any} */ (globalThis).played = true;
      });
    });
    await view.getByRole('button', { name: 'Play sample' }).click();
    await expect.poll(() => app.evaluate(() => /** @type {any} */ (globalThis).played)).toBe(true);
    await view.getByRole('button', { name: 'Use voice' }).click();
    await expect.poll(replies).toEqual(['continue', 'continue']);
    await send({ type: 'error', text: 'Voice settings changed.' });
    await expect(view.locator('#detail')).toHaveText('Voice settings changed.');
    await expect(view.locator('#next')).toBeHidden();
    await view.getByRole('button', { name: 'Close' }).click();
    await expect.poll(() => view.isClosed()).toBe(true);
  } finally {
    await app.close();
  }
});

test('first voice selection shows size and cancels without touching Japanese or downloading', async () => {
  const env = menuVoiceEnv(test.info().outputPath('home'));
  const file = path.join(env.ECHAN_HOME, 'config.json');
  const saved = {
    voice: true,
    bubble: true,
    tts: { language: 'ja', model: 'irodori-tts-v5', voice: 'echan-calm' },
  };
  writeFileSync(file, JSON.stringify(saved));
  const { app, page } = await launch({
    ...env,
    ECHAN_KITTEN_PYTHON: '',
    ECHAN_KITTEN_CACHE: '',
    ECHAN_VOX_SERVER: process.execPath,
    ECHAN_VOX_DIR: path.join(env.ECHAN_HOME, 'mandarin'),
  });
  try {
    for (const index of [1, 2]) {
      const setup = app.waitForEvent('window', { timeout: 10000 });
      await app.evaluate((_electron, i) => {
        const menu = /** @type {any} */ (globalThis).__echanTray();
        menu.find((/** @type {any} */ item) => item.label === 'Voice language').submenu[i].click();
      }, index);
      const dialog = await setup;
      await expect(dialog.locator('#detail')).toContainText(
        index === 1 ? 'KittenTTS 2' : 'VoxCPM2'
      );
      await expect(dialog.locator('#detail')).toContainText('GB');
      await expect(dialog.getByRole('button', { name: 'Download & set up' })).toBeVisible();
      await dialog.screenshot({ path: test.info().outputPath('setup-' + index + '.png') });
      if (index === 1) await dialog.getByRole('button', { name: 'Cancel' }).click();
      else await dialog.close();
      await expect
        .poll(() =>
          app.evaluate(
            () =>
              /** @type {any} */ (globalThis)
                .__echanTray()
                .find((/** @type {any} */ item) => item.label === 'Voice language').enabled
          )
        )
        .toBe(true);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(saved);
      await expect(page.locator('#bubble')).toHaveAttribute('lang', 'ja');
      expect(existsSync(path.join(env.ECHAN_HOME, 'voice-tools'))).toBe(false);
    }
  } finally {
    await app.close();
  }
});

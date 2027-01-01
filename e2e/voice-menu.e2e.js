import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { launch, menuVoiceEnv } from './helpers.js';

test('the tray reports an unmanaged speech server and keeps the previous selection', async () => {
  const env = menuVoiceEnv(test.info().outputPath('home'));
  const file = path.join(env.ECHAN_HOME, 'config.json');
  let changed = false;
  const server = createServer((_req, res) => {
    const current = JSON.parse(readFileSync(file, 'utf8'));
    if (!changed && current.tts.voice === 'echan-calm') {
      changed = true;
      current.tts.leadMs = 800;
      writeFileSync(file, JSON.stringify(current));
    }
    if (current.tts.model === 'irodori-tts-mf' && current.tts.irodori.speed === 1) {
      current.tts.irodori.speed = 1.1;
      writeFileSync(file, JSON.stringify(current));
    }
    if (current.tts.voice === 'echan-calm') setTimeout(() => res.end('{"data":[]}'), 600);
    else res.end('{"data":[]}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const tts = {
      model: 'irodori-tts-v5',
      voice: 'echan',
      port,
      speech: path.join(env.ECHAN_HOME, 'stub'),
    };
    writeFileSync(
      file,
      JSON.stringify({ voice: true, tts: { ...tts, irodori: { steps: 16, speed: 1 } } })
    );
    const { app } = await launch(env);
    try {
      await app.evaluate(({ dialog }) => {
        const test = /** @type {any} */ (globalThis);
        test.alerts = [];
        dialog.showErrorBox = (title, message) => test.alerts.push([title, message]);
        test.__echanUseCatalog({
          models: [
            { name: 'irodori-tts-v5', type: 'f16', files: [{ type: 'f16', fetched: true }] },
            { name: 'irodori-tts-mf', type: 'f16', files: [{ type: 'f16', fetched: true }] },
          ],
        });
      });
      for (const [i, [menu, label]] of [
        ['Speaking voice', 'echan-calm'],
        ['Voice model', 'irodori-tts-mf'],
      ].entries()) {
        await app.evaluate(
          (_electron, [menu, label]) => {
            const test = /** @type {any} */ (globalThis);
            const choice = test.__echanTray().find((/** @type {any} */ m) => m.label === menu);
            choice.submenu.find((/** @type {any} */ c) => c.label === label).click();
          },
          [menu, label]
        );
        await expect
          .poll(() => app.evaluate(() => /** @type {any} */ (globalThis).alerts.length), {
            timeout: 8000,
          })
          .toBe(i + 1);
        expect(JSON.parse(readFileSync(file, 'utf8')).tts).toMatchObject(tts);
        expect(JSON.parse(readFileSync(file, 'utf8')).tts.leadMs).toBe(800);
        expect(JSON.parse(readFileSync(file, 'utf8')).tts.irodori).toMatchObject({
          steps: 16,
          speed: i === 0 ? 1 : 1.1,
        });
        expect(server.listening).toBe(true);
      }
    } finally {
      await app.close();
    }
  } finally {
    server.close();
  }
});

test('the Japanese voice toggle reports a missing engine', async () => {
  const env = menuVoiceEnv(test.info().outputPath('home'));
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  server.close();
  await once(server, 'close');
  writeFileSync(
    path.join(env.ECHAN_HOME, 'config.json'),
    JSON.stringify({
      voice: false,
      tts: { port, speech: path.join(env.ECHAN_HOME, 'absent-speech'), style: null },
    })
  );
  const { app } = await launch(env);
  try {
    await app.evaluate(({ dialog }) => {
      const state = /** @type {any} */ (globalThis);
      state.message = '';
      dialog.showErrorBox = (title) => {
        state.message = title;
      };
      state
        .__echanTray()
        .find((/** @type {any} */ m) => m.label === 'Voice')
        .click();
    });
    await expect
      .poll(() => app.evaluate(() => /** @type {any} */ (globalThis).message), { timeout: 8500 })
      .toMatch(/voice/i);
  } finally {
    await app.close();
  }
});

test('a language switch without a setup window reports a failed settings write', async () => {
  const env = menuVoiceEnv(test.info().outputPath('home'));
  const file = path.join(env.ECHAN_HOME, 'config.json');
  writeFileSync(file, JSON.stringify({ voice: false, tts: { language: 'en' } }));
  const { app } = await launch(env);
  try {
    writeFileSync(file + '.lock', 'occupied');
    await app.evaluate(({ dialog }) => {
      const state = /** @type {any} */ (globalThis);
      state.message = '';
      dialog.showErrorBox = (title) => {
        state.message = title;
      };
      state
        .__echanTray()
        .find((/** @type {any} */ m) => m.label === 'Voice language')
        .submenu[0].click();
    });
    await expect
      .poll(() => app.evaluate(() => /** @type {any} */ (globalThis).message), { timeout: 6500 })
      .toMatch(/language/);
    expect(JSON.parse(readFileSync(file, 'utf8')).tts.language).toBe('en');
  } finally {
    await app.close();
  }
});

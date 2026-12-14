import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron as electron, expect, test } from '@playwright/test';
import { MODEL, launch } from './helpers.js';

test('the window is transparent, frameless and on top, and E-chan renders', async () => {
  const { app, page } = await launch();
  try {
    const win = await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      return {
        onTop: w.isAlwaysOnTop(),
        size: w.getSize(),
        opacity: w.getOpacity(),
      };
    });
    expect(win.onTop).toBe(true);
    expect(win.size).toEqual([480, 760]);
    // Test windows render but stay invisible, so a run never shows extra E-chans on the screen.
    expect(win.opacity).toBe(0);
    // dock.hide() settles asynchronously on macOS.
    await expect
      .poll(() => app.evaluate(({ app }) => app.dock?.isVisible() ?? false), { timeout: 5000 })
      .toBe(false);
    // getBackgroundColor() drops the alpha; the page background is what must stay clear.
    const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(background).toBe('rgba(0, 0, 0, 0)');

    // Read the canvas right after a draw: corners stay transparent, the middle holds her.
    const pixels = await page.evaluate(() => {
      const { player } = /** @type {any} */ (window).__echan;
      const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('stage'));
      player.draw();
      const gl = /** @type {WebGLRenderingContext} */ (canvas.getContext('webgl'));
      const at = (/** @type {number} */ fx, /** @type {number} */ fy) => {
        const out = new Uint8Array(4);
        gl.readPixels(
          Math.floor(canvas.width * fx),
          Math.floor(canvas.height * fy),
          1,
          1,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          out
        );
        return out[3];
      };
      let covered = 0;
      for (let y = 0.1; y < 0.95; y += 0.05)
        for (let x = 0.3; x < 0.7; x += 0.05) covered += +(at(x, y) > 200);
      return { corner: at(0.01, 0.99), covered, size: [canvas.width, canvas.height] };
    });
    expect(pixels.corner).toBe(0);
    expect(pixels.covered).toBeGreaterThan(40);

    // The tray shows the echan icon: a template silhouette on macOS, the color one elsewhere.
    const icon = await app.evaluate(() => /** @type {any} */ (globalThis).__echanTrayIcon());
    expect(icon.empty).toBe(false);
    expect(icon.template).toBe(process.platform === 'darwin');
    expect(icon.size.width).toBe(process.platform === 'darwin' ? 18 : 32);
  } finally {
    await app.close();
  }
});

test('exits with an error when the control server cannot start', async () => {
  // Named pipes have no path length limit, so this way of failing exists only on Unix.
  test.skip(process.platform === 'win32', 'Unix socket path limit only');
  // A data folder this deep makes the socket path longer than Unix sockets allow.
  const deep = path.join(
    realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-e2e-'))),
    'x'.repeat(120)
  );
  const app = await electron.launch({
    args: ['.'],
    env: { ...process.env, ECHAN_E2E: '1', ECHAN_HOME: deep, ECHAN_MODEL: MODEL },
  });
  const exited = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 15000);
    app.process().once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  expect(exited).toBe(1);
});

test('the bridge hands nothing of ipcRenderer to the page', async () => {
  const { app, page } = await launch();
  try {
    const leaked = await page.evaluate(() => {
      const host = /** @type {any} */ (window).echanHost;
      return [
        host.onCursor(() => {}),
        host.onAudio(() => {}),
        host.onRequest(async () => ({})),
      ].map((v) => typeof v);
    });
    expect(leaked).toEqual(['undefined', 'undefined', 'undefined']);
  } finally {
    await app.close();
  }
});

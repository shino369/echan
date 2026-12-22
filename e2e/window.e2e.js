import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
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
    // No Dock icon, for the real app and for test apps alike.
    expect(await app.evaluate(({ app }) => app.dock?.isVisible() ?? false)).toBe(false);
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

test('dragging moves E-chan without resizing her window', async () => {
  // On Windows at fractional display scales Electron rounds the window size up when setPosition
  // reads it back, so the drag loop must write the explicit size instead.
  const { app, page } = await launch({}, ['--force-device-scale-factor=1.5']);
  try {
    const before = await app.evaluate(({ BrowserWindow, screen }) => {
      const win = BrowserWindow.getAllWindows()[0];
      // Hide the window from the gaze timer so only the drag handler polls the fake cursor.
      /** @type {any} */ (win).isVisible = () => false;
      const state = /** @type {any} */ (globalThis);
      state.__fakeCursor = { x: 400, y: 400 };
      state.__cursorCalls = 0;
      screen.getCursorScreenPoint = () => {
        state.__cursorCalls += 1;
        return { ...state.__fakeCursor };
      };
      return win.getBounds();
    });
    await page.evaluate(() => /** @type {any} */ (window).echanHost.dragStart());
    // The drag handler reads the start cursor once when it handles drag:start.
    await expect
      .poll(() => app.evaluate(() => /** @type {any} */ (globalThis).__cursorCalls))
      .toBeGreaterThan(0);
    for (let i = 1; i <= 10; i++) {
      await app.evaluate(
        (_electron, pos) => {
          /** @type {any} */ (globalThis).__fakeCursor = pos;
        },
        { x: 400 + i, y: 400 + i }
      );
      // Wait until a drag tick applied this cursor position before moving on.
      await expect
        .poll(async () => {
          const b = await app.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows()[0].getBounds()
          );
          return [b.x - before.x, b.y - before.y];
        })
        .toEqual([i, i]);
    }
    await page.evaluate(() => /** @type {any} */ (window).echanHost.dragEnd());
    const after = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getBounds()
    );
    expect(after).toEqual({ ...before, x: before.x + 10, y: before.y + 10 });
  } finally {
    await app.close();
  }
});

test('scaling keeps the bottom-right corner fixed at an odd window position', async () => {
  const { app, page } = await launch({}, ['--force-device-scale-factor=1.5']);
  try {
    // At an odd DIP position Electron reports an outward-rounded window size on Windows.
    const before = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setBounds({ x: 1001, y: 501, width: 480, height: 760 });
      return win.getBounds();
    });
    expect(before).toMatchObject({ x: 1001, y: 501 });
    await page.evaluate(() => /** @type {any} */ (window).echanHost.scale(1));
    await expect
      .poll(async () =>
        app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds().width)
      )
      .not.toBe(before.width);
    const after = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getBounds()
    );
    // Anchored on the known 480x760 size, not on the outward-rounded getBounds() size.
    expect(after.x).toBe(1001 + 480 - 528);
    expect(after.y).toBe(501 + 760 - 836);
  } finally {
    await app.close();
  }
});

test('scaling above 2x works via tray presets and the mouse wheel up to 4x', async () => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-e2e-')));
  writeFileSync(path.join(home, 'state.json'), JSON.stringify({ scale: 2.5 }));
  const { app, page } = await launch({ ECHAN_HOME: home });
  try {
    // A saved >2x scale restores at full size even when taller than the display work area.
    const initialBounds = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getBounds()
    );
    expect(initialBounds).toMatchObject({ width: 1200, height: 1900 });

    const labels = await app.evaluate(() => {
      const items = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
      const size = items.find((item) => item.label === 'Size');
      return /** @type {{ label: string, checked: boolean }[]} */ (
        size?.submenu?.map((/** @type {any} */ item) => ({
          label: item.label,
          checked: item.checked,
        })) ?? []
      );
    });
    expect(labels.map((item) => item.label)).toContain('250%');
    expect(labels.map((item) => item.label)).toContain('400%');
    expect(labels.find((item) => item.label === '250%')?.checked).toBe(true);

    // Wheel up from 2.5x moves to 2.6x (1248x1976) without snapping back to 2x or skipping steps.
    await page.evaluate(() => /** @type {any} */ (window).echanHost.scale(1));
    await expect
      .poll(async () =>
        app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds())
      )
      .toMatchObject({ width: 1248, height: 1976 });

    // Selecting 400% from the tray sets the 4x window size and clamps further wheel-up.
    await app.evaluate(() => {
      const items = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
      const size = items.find((item) => item.label === 'Size');
      size.submenu.find((/** @type {any} */ item) => item.label === '400%').click();
    });
    await expect
      .poll(async () =>
        app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds())
      )
      .toMatchObject({ width: 1920, height: 3040 });

    const buildsBefore = await app.evaluate(() =>
      /** @type {any} */ (globalThis).__echanTrayBuilds()
    );
    await page.evaluate(() => /** @type {any} */ (window).echanHost.scale(1));
    await expect
      .poll(() => app.evaluate(() => /** @type {any} */ (globalThis).__echanTrayBuilds()))
      .toBeGreaterThan(buildsBefore);
    const afterClamp = await app.evaluate(({ BrowserWindow }) => {
      const items = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
      const size = items.find((item) => item.label === 'Size');
      return {
        bounds: BrowserWindow.getAllWindows()[0].getBounds(),
        checked400: size.submenu.find((/** @type {any} */ item) => item.label === '400%')?.checked,
      };
    });
    expect(afterClamp.checked400).toBe(true);
    expect(afterClamp.bounds).toMatchObject({ width: 1920, height: 3040 });
  } finally {
    await app.close();
  }
});

test('re-asserts always-on-top on Windows when the OS demotes the window', async () => {
  test.skip(process.platform !== 'win32', 'Windows topmost recovery only');
  const { app } = await launch();
  try {
    // Blur immediately restores topmost synchronously when Windows stripped WS_EX_TOPMOST.
    const afterBlur = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setAlwaysOnTop(false);
      win.emit('blur');
      return win.isAlwaysOnTop();
    });
    expect(afterBlur).toBe(true);

    // Silent demotion while unfocused (no blur event) recovers via the periodic topmost guard.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setAlwaysOnTop(false);
    });
    await expect
      .poll(
        () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isAlwaysOnTop()),
        { timeout: 3000 }
      )
      .toBe(true);

    // A hidden window stays hidden and is not touched by the topmost guard.
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.hide();
      win.setAlwaysOnTop(false);
    });
    await new Promise((r) => setTimeout(r, 1200));
    const hidden = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      return { visible: win.isVisible(), onTop: win.isAlwaysOnTop() };
    });
    expect(hidden).toEqual({ visible: false, onTop: false });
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

test('a CLI launch quits after binding when the avatar switch is off', async () => {
  // `echan off` can run while a just-launched Electron is still starting (no socket yet); the
  // launch marker makes it re-read the avatar switch once the socket is up.
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-e2e-')));
  const app = await electron.launch({
    args: ['.'],
    env: {
      ...process.env,
      ECHAN_E2E: '1',
      ECHAN_HOME: home,
      ECHAN_MODEL: MODEL,
      ECHAN_LAUNCHED: '1',
    },
  });
  const exited = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), 15000);
    app.process().once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  expect(exited).toBe(0);
});

test('a CLI launch stays open while the avatar switch is on', async () => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-e2e-')));
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ avatar: true }));
  const { app, page } = await launch({ ECHAN_LAUNCHED: '1', ECHAN_HOME: home });
  try {
    expect(await page.evaluate(() => Boolean(/** @type {any} */ (window).__echan))).toBe(true);
  } finally {
    await app.close();
  }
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

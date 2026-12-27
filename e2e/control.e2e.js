import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { request } from '../src/shared/client.js';
import { visibleArea } from '../src/shared/geometry.js';
import { launch } from './helpers.js';

const VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8')
).version;

test.describe.configure({ mode: 'serial' });

/** @type {Awaited<ReturnType<typeof launch>>} */
let ctx;

test.beforeAll(async () => {
  ctx = await launch();
});
test.afterAll(async () => ctx?.app.close());

/** @param {unknown} json */
const command = (json) =>
  request({ socketPath: ctx.sock, token: ctx.token, method: 'POST', path: '/v1/command', json });
const get = (/** @type {string} */ p) =>
  request({ socketPath: ctx.sock, token: ctx.token, path: p });
const pause = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The width and the alpha of the top-left pixel of an 8-bit RGBA PNG. The first pixel of the
 * first row is stored raw under every PNG filter, so inflating IDAT is enough.
 * @param {Buffer} png
 */
function firstPixel(png) {
  let at = 8;
  let width = 0;
  /** @type {Buffer[]} */
  const data = [];
  while (at < png.length) {
    const length = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    const body = png.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      expect([body[8], body[9]]).toEqual([8, 6]);
    }
    if (type === 'IDAT') data.push(body);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  return { width, alpha: raw[1 + 3] };
}

test('answers health, cues, and rig over the socket', async () => {
  expect((await get('/v1/health')).json).toMatchObject({ ok: true, version: VERSION });
  const cues = (await get('/v1/cues')).json.cues.map((/** @type {any} */ c) => c.name);
  expect(cues).toEqual(expect.arrayContaining(['idle', 'teasing', 'pat', 'proud']));
  const rig = (await get('/v1/rig')).json;
  expect(rig.parameters).toHaveLength(77);
  expect(rig.clips).toEqual(['Idle', 'Blink', 'Nod', 'Shake', 'Talk']);
  expect(rig.states.outfit).toEqual(['default', 'kareshirt', 'pop']);
});

test('plays a cue and reports it in the state', async () => {
  const res = await command({ cue: 'teasing' });
  expect(res).toMatchObject({ status: 200, json: { ok: true, cue: 'teasing' } });
  await pause(600);
  const state = (await get('/v1/state')).json;
  expect(state.cue).toBe('teasing');
  expect(state.values.ParamEarTilt).toBeCloseTo(0.3, 1);
});

test('holds a direct value over the Idle clip, then releases it', async () => {
  await command({ op: 'params', values: { ParamAngleZ: 12, ParamEyeLOpen: 1.6 }, fade: 0 });
  await pause(300);
  const held = (await get('/v1/state')).json;
  expect(held.held).toEqual(expect.arrayContaining(['ParamAngleZ', 'ParamEyeLOpen']));
  expect(held.values.ParamEyeLOpen).toBeCloseTo(1.6, 2);
  expect(held.values.ParamAngleZ).toBeGreaterThan(11);
  expect(held.behaviors).toBeTruthy();
  await command({ op: 'release', params: 'all', fade: 0 });
  await pause(200);
  expect((await get('/v1/state')).json.held).toEqual([]);
});

test('refuses an unknown cue with the valid names', async () => {
  const res = await command({ cue: 'dance' });
  expect(res.status).toBe(400);
  expect(res.json.error).toBe('unknown cue "dance"');
  expect(res.json.fix).toMatch(/teasing/);
});

test('changes and saves persistent states', async () => {
  await command({ state: { outfit: 'pop' } });
  await pause(800);
  expect((await get('/v1/state')).json.values.ParamOutfit).toBe(2);
  const saved = JSON.parse(readFileSync(path.join(ctx.home, 'state.json'), 'utf8'));
  expect(saved.avatar.state.outfit).toBe('pop');
  await command({ state: { outfit: 'default' } });
});

test('saves a defined cue to motions.user.json and plays it', async () => {
  const res = await command({
    op: 'define',
    cue: 'wink2',
    spec: {
      description: 'test wink',
      expression: 'smile',
      params: { ParamEyeLOpen: 0 },
      duration: 1,
    },
    save: true,
  });
  expect(res.status).toBe(200);
  await pause(200);
  const user = JSON.parse(readFileSync(path.join(ctx.home, 'motions.user.json'), 'utf8'));
  expect(user.cues.wink2).toMatchObject({ description: 'test wink', expression: 'smile' });
  expect((await command({ cue: 'wink2' })).json.cue).toBe('wink2');
});

test('shows a text line in the dialogue box and hides it when switched off', async () => {
  await command({ text: 'ざこざこ、おじさん♡', for: 2 });
  await ctx.page.waitForFunction(
    () => document.getElementById('bubble')?.textContent === 'ざこざこ、おじさん♡'
  );
  // The bundled Yusei Magic font loads (CSP font-src, echan:// font type), and the bubble is
  // slightly see-through.
  const look = await ctx.page.evaluate(async () => {
    // Load it explicitly: right after the text is set, layout may not have asked for it yet.
    await document.fonts.load('16px "Yusei Magic"', 'ざこ');
    const bubble = /** @type {HTMLElement} */ (document.getElementById('bubble'));
    const style = getComputedStyle(bubble);
    return {
      family: style.fontFamily,
      loaded: document.fonts.check('16px "Yusei Magic"', 'ざこ'),
      background: style.backgroundColor,
    };
  });
  expect(look.family).toMatch(/^"Yusei Magic"/);
  expect(look.loaded).toBe(true);
  expect(
    await ctx.page.evaluate(
      () => [...document.fonts].find((font) => font.family.includes('LXGW'))?.status
    )
  ).toBe('unloaded');
  const alpha = Number(look.background.match(/rgba?\([^)]*[,/]\s*([\d.]+)\)/)?.[1] ?? 1);
  expect(alpha).toBeGreaterThan(0.6);
  expect(alpha).toBeLessThan(0.9);
  // Long lines still fit inside the window, heart included: a three-line spoken chunk at full
  // size, and an 80-character dialogue-box line (the longest) with smaller text.
  const fits = async (/** @type {string} */ text) => {
    await command({ text, for: 3 });
    await ctx.page.waitForFunction(
      (t) => document.getElementById('bubble')?.textContent === t,
      text
    );
    return ctx.page.evaluate(() => {
      const bubble = /** @type {HTMLElement} */ (document.getElementById('bubble'));
      return {
        top: bubble.getBoundingClientRect().top,
        heartTop: parseFloat(getComputedStyle(bubble, '::before').top),
        shrunk: bubble.style.fontSize !== '',
      };
    });
  };
  const three = await fits(
    'おじさん、テスト全部通ったよ。まずコミットが残ってるかと、レビューの指摘を見るね。'
  );
  expect(three.shrunk).toBe(false);
  expect(three.top).toBeGreaterThanOrEqual(0);
  expect(three.heartTop).toBeGreaterThanOrEqual(0); // the heart sits low, not above the box
  const longest = await fits('あ'.repeat(40) + 'い'.repeat(40));
  expect(longest.shrunk).toBe(true);
  expect(longest.top).toBeGreaterThanOrEqual(0);
  await command({ op: 'ui', bubble: false });
  expect(
    await ctx.page.evaluate(
      () => /** @type {HTMLElement} */ (document.getElementById('bubble')).hidden
    )
  ).toBe(true);
  await command({ text: 'hidden line' });
  await pause(200);
  expect(await ctx.page.evaluate(() => document.getElementById('bubble')?.textContent)).toBe('');
  await command({ op: 'ui', bubble: true });
});

test('keeps the speech bubble inside the screen when E-chan is near an edge', async () => {
  const long = 'おじさん、テスト全部通ったよ。まずコミットが残ってるかと、レビューの指摘を見るね。';
  const show = async (/** @type {string} */ text) => {
    await ctx.page.evaluate((/** @type {string} */ t) => {
      /** @type {any} */ (window).__echan.bubble.say(t, 5);
    }, text);
    await ctx.page.waitForFunction(
      (/** @type {string} */ t) => document.getElementById('bubble')?.textContent === t,
      text
    );
  };
  const initial = await ctx.app.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const bounds = win.getBounds();
    return { bounds, workArea: screen.getDisplayMatching(bounds).workArea };
  });
  let virtualWorkArea = /** @type {typeof initial.workArea | null} */ (null);
  const move = async (/** @type {number} */ x, /** @type {number} */ y) => {
    const bounds = await ctx.app.evaluate(
      ({ BrowserWindow }, pos) => {
        const win = BrowserWindow.getAllWindows()[0];
        win.setBounds({ ...win.getBounds(), x: pos.x, y: pos.y });
        return win.getBounds();
      },
      { x, y }
    );
    // macOS clamps the window's top. Shift the work-area edge by the difference to test the
    // same clipped area in the renderer while retaining the native horizontal move.
    virtualWorkArea =
      bounds.y === y ? null : { ...initial.workArea, y: initial.workArea.y + bounds.y - y };
    if (virtualWorkArea) {
      await ctx.page.evaluate(
        (area) => {
          /** @type {any} */ (window).__echan.bubble.setArea(area);
        },
        visibleArea(bounds, virtualWorkArea)
      );
    }
  };
  const measure = async () => {
    const view = await ctx.app.evaluate(({ BrowserWindow, screen }) => {
      const bounds = BrowserWindow.getAllWindows()[0].getBounds();
      return { bounds, workArea: screen.getDisplayMatching(bounds).workArea };
    });
    const box = await ctx.page.evaluate(() => {
      const el = /** @type {HTMLElement} */ (document.getElementById('bubble'));
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const tail = getComputedStyle(el, '::after');
      return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        fontSize: el.style.fontSize,
        tail:
          rect.left +
          parseFloat(style.borderLeftWidth) +
          parseFloat(tail.left) +
          parseFloat(tail.borderLeftWidth),
      };
    });
    return {
      bounds: view.bounds,
      workArea: virtualWorkArea ?? view.workArea,
      fontSize: box.fontSize,
      screen: {
        left: view.bounds.x + box.left,
        right: view.bounds.x + box.right,
        top: view.bounds.y + box.top,
        bottom: view.bounds.y + box.bottom,
        tail: view.bounds.x + box.tail,
        head: view.bounds.x + view.bounds.width * 0.625,
      },
    };
  };
  const reported = async () => {
    const m = await measure();
    const windowRight = m.bounds.x + m.bounds.width;
    const workRight = m.workArea.x + m.workArea.width;
    return {
      inside:
        m.screen.left >= m.workArea.x &&
        m.screen.right <= Math.min(windowRight, workRight) &&
        m.screen.top >= m.workArea.y &&
        m.screen.bottom <= m.workArea.y + m.workArea.height,
      tailInside: m.screen.tail >= m.screen.left && m.screen.tail <= m.screen.right,
      tailNearHead: Math.abs(m.screen.tail - m.screen.head) <= m.bounds.width * 0.04,
    };
  };
  const inside = { inside: true, tailInside: true, tailNearHead: true };
  try {
    // The bubble must draw above the avatar canvas when they overlap.
    const stack = await ctx.page.evaluate(() => {
      const bubble = /** @type {HTMLElement} */ (document.getElementById('bubble'));
      const stage = /** @type {HTMLElement} */ (document.getElementById('stage'));
      return {
        bubble: Number(getComputedStyle(bubble).zIndex) || 0,
        stage: Number(getComputedStyle(stage).zIndex) || 0,
      };
    });
    expect(stack.bubble).toBeGreaterThan(stack.stage);

    // While the line types out, the box starts small: the tail must stay attached to it.
    const first = await ctx.page.evaluate(async (/** @type {string} */ text) => {
      /** @type {any} */ (window).__echan.bubble.say(text, 5);
      const el = /** @type {HTMLElement} */ (document.getElementById('bubble'));
      while (el.textContent !== text[0]) await new Promise((r) => requestAnimationFrame(r));
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const tail = getComputedStyle(el, '::after');
      return {
        left: rect.left,
        right: rect.right,
        tail:
          rect.left +
          parseFloat(style.borderLeftWidth) +
          parseFloat(tail.left) +
          parseFloat(tail.borderLeftWidth),
      };
    }, long);
    expect(first.tail).toBeGreaterThanOrEqual(first.left);
    expect(first.tail).toBeLessThanOrEqual(first.right);

    // Left edge: the window itself hangs 120 px off screen, so the box must slide right.
    await move(initial.workArea.x - 120, initial.workArea.y);
    await show(long);
    await expect.poll(reported).toEqual(inside);

    // Right edge: moving the window while the line stays up moves the box with it.
    await move(
      initial.workArea.x + initial.workArea.width - initial.bounds.width + 120,
      initial.workArea.y
    );
    await expect.poll(reported).toEqual(inside);

    // Top edge: the box shrinks/drops to stay below the top of the screen.
    await move(initial.workArea.x - 120, initial.workArea.y - 80);
    await show('あ'.repeat(80));
    await expect.poll(reported).toMatchObject({ inside: true, tailInside: true });
    const top = (await measure()).screen.top;
    expect(top).toBeGreaterThanOrEqual(initial.workArea.y);

    // 120 px above the top, it can still drop toward her head at full font size.
    await move(initial.workArea.x - 120, initial.workArea.y - 120);
    await show(long);
    await expect.poll(reported).toEqual(inside);
    expect((await measure()).fontSize).toBe('');

    // Further up, it flips below her head at full size instead of shrinking.
    await move(initial.workArea.x - 120, initial.workArea.y - 180);
    await show(long);
    await expect.poll(reported).toEqual(inside);
    const flipped = await measure();
    expect(flipped.fontSize).toBe('');
    expect(flipped.screen.top).toBeGreaterThan(flipped.bounds.y + flipped.bounds.height * 0.31);
    const tail = await ctx.page.evaluate(() => {
      const style = getComputedStyle(
        /** @type {HTMLElement} */ (document.getElementById('bubble')),
        '::after'
      );
      return { top: style.borderTopColor, bottom: style.borderBottomColor };
    });
    expect(tail.bottom).not.toBe('rgba(0, 0, 0, 0)');
    expect(tail.top).toBe('rgba(0, 0, 0, 0)');
  } finally {
    await move(initial.bounds.x, initial.bounds.y);
    await ctx.page.evaluate(() => /** @type {any} */ (window).__echan.bubble.hide());
  }
});

test('returns a transparent PNG snapshot', async () => {
  const res = await get('/v1/snapshot?scale=0.5');
  expect(res.status).toBe(200);
  const png = /** @type {Buffer} */ (res.body);
  expect(png.subarray(1, 4).toString()).toBe('PNG');
  expect(png.length).toBeGreaterThan(10_000);
  const corner = firstPixel(png);
  expect(corner.alpha).toBe(0);
  expect(corner.width).toBeGreaterThan(100);
});

test('toggles Follow cursor from the tray menu and reflects look commands', async () => {
  const followItem = () =>
    ctx.app.evaluate(() => {
      const items = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
      const item = items.find((i) => i.label === 'Follow cursor');
      return item ? { checked: item.checked, enabled: item.enabled } : null;
    });
  const clickFollow = () =>
    ctx.app.evaluate(() => {
      const items = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
      items.find((i) => i.label === 'Follow cursor')?.click();
    });

  await command({ look: 'user' });
  await pause(150);
  expect(await followItem()).toEqual({ checked: false, enabled: true });

  await clickFollow();
  await pause(800);
  expect((await get('/v1/state')).json.look).toBe('cursor');
  expect(await followItem()).toEqual({ checked: true, enabled: true });
  const savedOn = JSON.parse(readFileSync(path.join(ctx.home, 'state.json'), 'utf8'));
  expect(savedOn.avatar.look).toBe('cursor');

  await clickFollow();
  await pause(200);
  expect((await get('/v1/state')).json.look).toBe('user');
  expect(await followItem()).toEqual({ checked: false, enabled: true });

  // Restore cursor following for subsequent checks.
  await clickFollow();
  await pause(150);
  expect((await get('/v1/state')).json.look).toBe('cursor');
});

test('keeps Lock position and Always click through checkboxes in sync', async () => {
  const toggleAndRead = (/** @type {string} */ label) =>
    ctx.app.evaluate((_e, lbl) => {
      const before = /** @type {any} */ (globalThis).__echanTrayBuilds();
      const items = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
      items.find((i) => i.label === lbl)?.click();
      const after = /** @type {any} */ (globalThis).__echanTrayBuilds();
      const updated = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
      return { checked: updated.find((i) => i.label === lbl)?.checked, rebuilt: after > before };
    }, label);

  expect(await toggleAndRead('Lock position')).toEqual({ checked: true, rebuilt: true });
  expect((await get('/v1/state')).json.window.locked).toBe(true);
  expect(await toggleAndRead('Lock position')).toEqual({ checked: false, rebuilt: true });

  expect(await toggleAndRead('Always click through')).toEqual({ checked: true, rebuilt: true });
  expect((await get('/v1/state')).json.window.clickThrough).toBe(true);
  expect(await toggleAndRead('Always click through')).toEqual({ checked: false, rebuilt: true });
});

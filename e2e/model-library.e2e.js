// The model library: config.json "model" picks the starting folder, the tray Model submenu and
// `echan model` switch and reload the avatar, and dropped-in / deleted folders are picked up.
import { spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { request } from '../src/shared/client.js';
import { writeMinimalPackage } from '../test/cubism-fixtures.js';
import { MODEL, launch, menuVoiceEnv } from './helpers.js';

test.describe.configure({ mode: 'serial' });

/** @type {Awaited<ReturnType<typeof launch>>} */
let ctx;
let home = '';
let sources = '';
let mainStderr = '';

const MODEL_FILES = ['p2l.js', 'p2l_runtime.wasm', 'rig.json', 'rig.p2lrt', 'web_ui.json'];

/** Minimal GGUF header with a general.architecture key, enough for the tray's voice codec check. */
function voiceHeader(/** @type {string} */ arch) {
  const str = (/** @type {string} */ t) => {
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(Buffer.byteLength(t)));
    return Buffer.concat([len, Buffer.from(t)]);
  };
  const head = Buffer.alloc(24);
  head.write('GGUF', 0);
  head.writeUInt32LE(3, 4);
  head.writeBigUInt64LE(1n, 16);
  const type = Buffer.alloc(4);
  type.writeUInt32LE(8);
  return Buffer.concat([head, str('general.architecture'), type, str(arch)]);
}

/**
 * Copies the test model's files (the two big ones hardlinked when the volume allows) into a
 * library folder, tagging rig.json with its name so the reloaded page proves which folder it read.
 */
function addModel(/** @type {string} */ name) {
  const dir = path.join(home, 'models', 'avatars', name);
  mkdirSync(dir, { recursive: true });
  for (const file of MODEL_FILES) {
    const src = path.join(MODEL, file);
    if (!existsSync(src)) continue;
    const dest = path.join(dir, file);
    if (file === 'rig.json') {
      writeFileSync(
        dest,
        JSON.stringify({ ...JSON.parse(readFileSync(src, 'utf8')), _model: name })
      );
    } else if (file === 'p2l_runtime.wasm' || file === 'rig.p2lrt') {
      try {
        linkSync(src, dest);
      } catch {
        copyFileSync(src, dest);
      }
    } else {
      copyFileSync(src, dest);
    }
  }
  return dir;
}

/** Waits until the current page reports it loaded the rig tagged with [name]. */
const loadedModel = async (/** @type {string} */ name) => {
  await ctx.page.waitForFunction((/** @type {string} */ n) => {
    const w = /** @type {any} */ (window);
    return Boolean(w.__echanError) || w.__echan?.rig?._model === n;
  }, name);
  const state = await ctx.page.evaluate(() => {
    const w = /** @type {any} */ (window);
    return { error: w.__echanError ?? null, model: w.__echan?.rig?._model ?? null };
  });
  expect(state.error).toBeNull();
  expect(state.model).toBe(name);
};

const config = () => JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8'));
const health = async () =>
  (await request({ socketPath: ctx.sock, token: ctx.token, path: '/v1/health' })).json;

/** [[name, checked]] of the tray Model submenu, or null when it is missing. */
async function modelItems() {
  const items = await ctx.app.evaluate(
    () => /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray())
  );
  const submenu = items.find((i) => i.label === 'Model');
  return submenu
    ? /** @type {[string, boolean][]} */ (
        submenu.submenu.map((/** @type {any} */ s) => [s.label, s.checked])
      )
    : null;
}

const trayLabels = async () =>
  (
    await ctx.app.evaluate(
      () => /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray())
    )
  ).map((/** @type {any} */ i) => i.label);

/** The tray Import submenu as {enabled, labels}, or null when missing. */
const importMenu = async () => {
  const items = await ctx.app.evaluate(
    () => /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray())
  );
  const item = items.find((i) => i.label === 'Import');
  return item
    ? { enabled: item.enabled, labels: item.submenu.map((/** @type {any} */ s) => s.label) }
    : null;
};

/**
 * Replaces the native open dialog in the main process with a stub returning [picked], or a
 * cancelled dialog when null; every call's options are recorded in __pickerOptions.
 * @param {string | null} picked
 */
const setPicker = (picked) =>
  ctx.app.evaluate(({ dialog }, value) => {
    const g = /** @type {any} */ (globalThis);
    g.__pickerOptions = [];
    /** @type {any} */ (dialog).showOpenDialog = async (
      /** @type {any} */ _win,
      /** @type {any} */ options
    ) => {
      g.__pickerOptions.push(options);
      return value === null
        ? { canceled: true, filePaths: [] }
        : { canceled: false, filePaths: [value] };
    };
  }, picked);

const pickerOptions = () =>
  ctx.app.evaluate(() => /** @type {any} */ (globalThis).__pickerOptions ?? []);

/** Clicks a tray item under Import. @param {string} label */
const clickImport = (label) =>
  ctx.app.evaluate((_e, text) => {
    const items = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
    items
      .find((i) => i.label === 'Import')
      ?.submenu.find((/** @type {any} */ s) => s.label === text)
      ?.click();
  }, label);

const clickModel = (/** @type {string} */ name) =>
  ctx.app.evaluate((_e, label) => {
    const items = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
    items
      .find((i) => i.label === 'Model')
      ?.submenu.find((/** @type {any} */ s) => s.label === label)
      ?.click();
  }, name);

/** Runs `echan <args>` against the test home. @param {string[]} args */
function cli(args) {
  const child = spawn(process.execPath, [path.resolve('cli/echan.js'), ...args], {
    env: { ...process.env, ECHAN_HOME: home, ECHAN_MODEL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, out, err }));
  });
}

test.beforeAll(async () => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-lib-')));
  sources = realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-lib-src-')));
  mkdirSync(path.join(home, 'models'), { recursive: true });
  addModel('alpha');
  // Give the second test rig extra horizontal canvas without distributing another model.
  const beta = path.join(addModel('beta'), 'p2l.js');
  writeFileSync(
    beta,
    readFileSync(beta, 'utf8') +
      `
    const create = P2LPlayer.create.bind(P2LPlayer);
    P2LPlayer.create = async (...args) => {
      const player = await create(...args);
      player.width *= 1.5;
      return player;
    };
  `
  );
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: 'alpha' }));
  ctx = await launch({ ...menuVoiceEnv(home), ECHAN_MODEL: '' });
  ctx.app.process().stderr?.on('data', (chunk) => {
    mainStderr += chunk;
  });
});
test.afterAll(async () => {
  await ctx?.app.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(sources, { recursive: true, force: true });
});

test('starts on config.json model and lists installed models in the tray', async () => {
  await loadedModel('alpha');
  expect(await health()).toMatchObject({
    model: path.join(home, 'models', 'avatars', 'alpha'),
    modelName: 'alpha',
  });
  expect(await modelItems()).toEqual([
    ['alpha', true],
    ['beta', false],
  ]);
  expect(await trayLabels()).toContain('Open models folder');
});

test('switches model from the tray menu and reloads the avatar', async () => {
  await clickModel('beta');
  await loadedModel('beta');
  const framing = await ctx.page.evaluate(() => {
    const { player } = /** @type {any} */ (window).__echan;
    player.draw();
    const { rect, scale } = player.layout();
    return { width: rect.width / innerWidth, height: (player.height * scale) / rect.height };
  });
  expect(framing.width).toBeCloseTo(1);
  expect(framing.height).toBeGreaterThan(0.9);
  // A saved E-chan position can put its old transparent left margin off screen.
  const win = await ctx.app.browserWindow(ctx.page);
  await win.evaluate((w) =>
    w.webContents.send('bubble:area', { x: 80, y: 0, width: 400, height: 760 })
  );
  await expect
    .poll(() =>
      ctx.page.evaluate(async () => {
        const { player } = /** @type {any} */ (window).__echan;
        const src = '../shared/framing.js';
        const { artBounds } = await import(src);
        player.draw();
        const { left, scale } = player.layout();
        return left + artBounds(player).left * scale;
      })
    )
    .toBeGreaterThan(80);
  // A bottom-anchored 2x window on a 1040 px work area, at half test scale.
  await win.evaluate((w) =>
    w.webContents.send('bubble:area', { x: 0, y: 240, width: 480, height: 520 })
  );
  await expect
    .poll(
      () =>
        ctx.page.evaluate(() => {
          const { bubble } = /** @type {any} */ (window).__echan;
          bubble.say('Hello', 5);
          const el = /** @type {HTMLElement} */ (document.getElementById('bubble'));
          const rect = el.getBoundingClientRect();
          const eyes = 240 + 97;
          return rect.bottom < eyes - 12 || rect.top > eyes + 12;
        }),
      { timeout: 2000 }
    )
    .toBe(true);
  await expect.poll(() => config().model).toBe('beta');
  await expect.poll(async () => (await health()).modelName).toBe('beta');
  expect((await health()).model).toBe(path.join(home, 'models', 'avatars', 'beta'));
  await expect.poll(modelItems).toEqual([
    ['alpha', false],
    ['beta', true],
  ]);
  // The reloaded window loaded the new model and still serves the control API.
  const shot = await request({
    socketPath: ctx.sock,
    token: ctx.token,
    path: '/v1/snapshot?scale=0.25',
  });
  expect(shot.status).toBe(200);
});

test('resynchronizes gaze and the visible bubble when layout catches up with the area event', async () => {
  if (config().model !== 'beta') {
    await clickModel('beta');
    await loadedModel('beta');
    await expect.poll(() => config().model).toBe('beta');
  }
  // Simulate the stale stage height seen when Electron reports the new bounds
  // before Chromium commits the final resize. No second IPC will arrive.
  const win = await ctx.app.browserWindow(ctx.page);
  await ctx.app.evaluate(({ ipcMain }) => {
    const state = /** @type {any} */ (globalThis);
    state.heads = [];
    const onChange = (/** @type {unknown} */ _event, /** @type {any} */ msg) => {
      if (msg?.head) state.heads.push(msg.head.y);
    };
    ipcMain.on('avatar:changed', onChange);
    state.stopHeadProbe = () => ipcMain.off('avatar:changed', onChange);
  });
  try {
    const heights = () =>
      ctx.app.evaluate(() => /** @type {number[]} */ (/** @type {any} */ (globalThis).heads));
    await ctx.page.evaluate(() => {
      const stage = /** @type {HTMLElement} */ (document.getElementById('stage'));
      stage.style.height = '240px';
      /** @type {any} */ (window).__echan.bubble.say('Hello', 12);
    });
    await win.evaluate((w) =>
      w.webContents.send('bubble:area', { x: 0, y: 240, width: 480, height: 520 })
    );
    await expect.poll(async () => (await heights()).at(-1)).toBeGreaterThan(0.65);
    const bubble = ctx.page.locator('#bubble');
    const top = () => bubble.evaluate((el) => el.getBoundingClientRect().top);
    const before = await top();
    await ctx.page.evaluate(() => {
      const stage = /** @type {HTMLElement} */ (document.getElementById('stage'));
      stage.style.height = '';
      window.dispatchEvent(new Event('resize'));
      window.dispatchEvent(new Event('resize'));
    });
    await expect.poll(async () => (await heights()).at(-1), { timeout: 2000 }).toBeLessThan(0.52);
    expect(await heights()).toHaveLength(2);
    // Correctly projected eyes leave too little space above. The bubble flips below them.
    expect(before).toBeLessThan(330);
    expect(await top()).toBeGreaterThan(365);
    await expect(bubble).toHaveClass(/below/);
  } finally {
    await ctx.app.evaluate(() => {
      const state = /** @type {any} */ (globalThis);
      state.stopHeadProbe();
      delete state.stopHeadProbe;
      delete state.heads;
    });
  }
});

test('switches, lists, and refuses models from the CLI', async () => {
  const switched = await cli(['model', 'alpha']);
  expect(switched.code).toBe(0);
  expect(switched.out).toContain('model: alpha');
  await loadedModel('alpha');
  expect(
    await ctx.page.locator('#stage').evaluate((el) => el.clientWidth / innerWidth)
  ).toBeCloseTo(0.75);
  await expect.poll(() => config().model).toBe('alpha');
  await expect.poll(async () => (await health()).modelName).toBe('alpha');
  await expect.poll(modelItems).toEqual([
    ['alpha', true],
    ['beta', false],
  ]);

  const listed = await cli(['model']);
  expect(listed.code).toBe(0);
  const lines = listed.out.trim().split(/\r?\n/);
  expect(lines[0]).toMatch(/^active: alpha /);
  expect(lines).toContain('* alpha  models/avatars/alpha');
  expect(lines).toContain('  beta  models/avatars/beta');
  expect(lines.at(-1)).toBe(`models folder: ${path.join(home, 'models')}`);

  const refused = await cli(['model', 'missing']);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain('not installed');
  expect(refused.err).toMatch(/Fix: /);
  expect(config().model).toBe('alpha');
});

test('picks up a folder added by hand, and a deleted one disappears', async () => {
  addModel('gamma');
  // The models/avatars watcher rebuilds the tray menu without any other action.
  await expect.poll(async () => (await modelItems())?.map(([name]) => name)).toContain('gamma');
  const switched = await cli(['model', 'gamma']);
  expect(switched.code).toBe(0);
  await loadedModel('gamma');
  await expect.poll(async () => (await health()).modelName).toBe('gamma');
  expect((await health()).model).toBe(path.join(home, 'models', 'avatars', 'gamma'));

  const bad = await request({
    socketPath: ctx.sock,
    token: ctx.token,
    method: 'POST',
    path: '/v1/model',
    json: { name: 'missing' },
  });
  expect(bad.status).toBe(400);
  expect(bad.json.error).toContain('not installed');
  expect(bad.json.fix).toContain('use one of');

  rmSync(path.join(home, 'models', 'avatars', 'beta'), { recursive: true, force: true });
  await expect.poll(async () => (await modelItems())?.map(([name]) => name)).not.toContain('beta');
  const listed = await cli(['model']);
  expect(listed.out).toContain('* gamma  models/avatars/gamma');
  expect(listed.out).not.toContain('beta');
  const gone = await cli(['model', 'beta']);
  expect(gone.code).toBe(1);
  expect(gone.err).toContain('not installed');
});

test('keeps the previous model when a model fails to load', async () => {
  addModel('broken');
  writeFileSync(path.join(home, 'models', 'avatars', 'broken', 'rig.json'), '{not json');
  const res = await cli(['model', 'broken']);
  expect(res.code).toBe(1);
  expect(res.err).toMatch(/did not load/);
  expect(res.out).toBe('');
  expect(config().model).toBe('gamma');
  expect((await health()).modelName).toBe('gamma');
  await loadedModel('gamma');
  await expect.poll(modelItems).toEqual([
    ['alpha', false],
    ['broken', false],
    ['gamma', true],
  ]);
  const bad = await request({
    socketPath: ctx.sock,
    token: ctx.token,
    method: 'POST',
    path: '/v1/model',
    json: { name: 'broken' },
  });
  expect(bad.status).toBe(500);
  expect(bad.json.error).toMatch(/did not load/);
  expect(config().model).toBe('gamma');
  expect((await health()).modelName).toBe('gamma');
  const shot = await request({
    socketPath: ctx.sock,
    token: ctx.token,
    path: '/v1/snapshot?scale=0.25',
  });
  expect(shot.status).toBe(200);
});

test('restores and redraws an active model when forced reimport fails', async () => {
  const dir = addModel('reimport');
  const previous = readFileSync(path.join(dir, 'rig.json'), 'utf8');
  writeFileSync(
    path.join(dir, 'motions.json'),
    JSON.stringify({ schema: 1, cues: { idle: { description: 'rest', clip: 'Idle' } } })
  );
  expect((await cli(['model', 'reimport'])).code).toBe(0);
  const pkg = writeMinimalPackage(path.join(sources, 'without-idle'));
  const model3 = JSON.parse(readFileSync(pkg.model3Path, 'utf8'));
  delete model3.FileReferences.Motions;
  writeFileSync(pkg.model3Path, JSON.stringify(model3));

  const result = await cli(['import', pkg.model3Path, '--name', 'reimport', '--force']);

  expect(result.code).toBe(1);
  expect(result.err).toContain('did not load');
  expect(readFileSync(path.join(dir, 'rig.json'), 'utf8')).toBe(previous);
  expect(config().model).toBe('reimport');
  await loadedModel('reimport');
  expect((await cli(['status'])).code).toBe(0);
});

test('leaves the current model loaded when recovery names another folder', async () => {
  addModel('recovery-target');
  expect((await cli(['model', 'alpha'])).code).toBe(0);
  const before = ctx.page.url();
  const redraw = (/** @type {string} */ reload) =>
    request({
      socketPath: ctx.sock,
      token: ctx.token,
      method: 'POST',
      path: '/v1/model',
      json: { reload },
    });
  const response = await redraw('recovery-target');
  expect(response.status).toBe(200);
  expect(response.json.model).toBe('alpha');
  expect((await redraw('invalid/name')).status).toBe(400);
  expect(ctx.page.url()).toBe(before);
  expect(config().model).toBe('alpha');
});

test('plays the same raw clip after reloading a saved cue', async () => {
  const pkg = writeMinimalPackage(path.join(sources, 'motion-collision'));
  const model3 = JSON.parse(readFileSync(pkg.model3Path, 'utf8'));
  const entries = model3.FileReferences.Motions.Idle;
  model3.FileReferences.Motions = { '': entries, idle: entries };
  writeFileSync(pkg.model3Path, JSON.stringify(model3));
  const imported = await cli(['import', pkg.model3Path, '--name', 'motion-collision']);
  expect(imported.code, imported.err).toBe(0);
  const defined = await request({
    socketPath: ctx.sock,
    token: ctx.token,
    method: 'POST',
    path: '/v1/command',
    json: {
      op: 'define',
      cue: 'raw_idle',
      spec: { description: 'unnamed motion', clip: 'raw:idle' },
      save: true,
    },
  });
  expect(defined.status).toBe(200);
  const file = path.join(home, 'motions.user.json');
  await expect.poll(() => existsSync(file)).toBe(true);
  expect((await cli(['model', 'motion-collision'])).code).toBe(0);
  expect(
    await ctx.page.evaluate(() => {
      const avatar = /** @type {any} */ (window).__echan;
      return avatar.mixer.set.cues.raw_idle.clip;
    })
  ).toBe('idle');
});

test('rejects a case-alias import before touching the existing model', async () => {
  const dir = addModel('CaseCheck');
  const aliased = path.join(path.dirname(dir), 'casecheck');
  test.skip(!existsSync(aliased), 'requires a case-insensitive library filesystem');
  const previous = readFileSync(path.join(dir, 'rig.json'), 'utf8');
  const pkg = writeMinimalPackage(path.join(sources, 'case-alias'));

  const result = await cli(['import', pkg.model3Path, '--name', 'casecheck', '--force']);

  expect(result.code).toBe(1);
  expect(result.err).toContain('CaseCheck');
  expect(readFileSync(path.join(dir, 'rig.json'), 'utf8')).toBe(previous);
});

test('refreshes the applied tray menu when files arrive inside an existing folder', async () => {
  await ctx.app.evaluate(({ Tray }) => {
    const original = Tray.prototype.setContextMenu;
    Tray.prototype.setContextMenu = function (menu) {
      const model = menu?.items.find((item) => item.label === 'Model');
      /** @type {any} */ (globalThis).__lateModelItems = model?.submenu?.items.map(
        (item) => item.label
      );
      return original.call(this, menu);
    };
  });
  mkdirSync(path.join(home, 'models', 'avatars', 'late-copy'));
  const menu = () => ctx.app.evaluate(() => /** @type {any} */ (globalThis).__lateModelItems);
  await expect.poll(menu).toBeDefined();
  expect(await menu()).not.toContain('late-copy');

  addModel('late-copy');

  await expect.poll(menu).toContain('late-copy');
});
test('lists the Import submenu and imports a Cubism folder picked in the dialog', async () => {
  expect(await importMenu()).toEqual({
    enabled: true,
    labels: ['Avatar model folder…', 'Avatar viewer HTML…', 'Voice sample…'],
  });
  const source = path.join(sources, 'cubism');
  writeMinimalPackage(source);
  await setPicker(source);
  await clickImport('Avatar model folder…');
  await expect.poll(async () => (await pickerOptions()).length).toBe(1);
  expect((await pickerOptions())[0]).toMatchObject({
    properties: ['openDirectory'],
    title: 'Import a Live2D Cubism model folder',
  });
  await expect.poll(() => config().model).toBe('model');
  await expect.poll(async () => (await health()).modelName).toBe('model');
  expect((await health()).model).toBe(path.join(home, 'models', 'avatars', 'model'));
  expect(existsSync(path.join(home, 'models', 'avatars', 'model', 'rig.p2lrt'))).toBe(true);
  // The reloaded window runs the imported rig and the tray Menu is usable again.
  await ctx.page.waitForFunction(() => {
    const w = /** @type {any} */ (window);
    return Boolean(w.__echan) && Array.isArray(w.__echan.rig?.parameters) && !w.__echanError;
  });
  await expect.poll(() => importMenu().then((m) => m?.enabled)).toBe(true);
  const shot = await request({
    socketPath: ctx.sock,
    token: ctx.token,
    path: '/v1/snapshot?scale=0.25',
  });
  expect(shot.status).toBe(200);
});

test('cancels the HTML picker and reports a failed voice import to the log', async () => {
  const before = config();
  await setPicker(null);
  await clickImport('Avatar viewer HTML…');
  await expect.poll(async () => (await pickerOptions()).length).toBe(1);
  expect((await pickerOptions())[0]).toMatchObject({
    properties: ['openFile'],
    filters: [{ name: 'Live2D viewer HTML', extensions: ['html', 'htm'] }],
  });
  expect(config()).toEqual(before);

  const missing = path.join(sources, 'missing.wav');
  await setPicker(missing);
  await clickImport('Voice sample…');
  await expect.poll(async () => (await pickerOptions()).length).toBe(1);
  expect((await pickerOptions())[0]).toMatchObject({
    properties: ['openFile'],
    filters: [{ name: 'Audio', extensions: ['wav', 'mp3', 'm4a', 'flac', 'ogg', 'opus', 'aac'] }],
  });
  await expect.poll(() => mainStderr).toContain('tray import failed');
  expect(mainStderr).toContain('audio file not found');
  expect(config()).toEqual(before);
  await expect.poll(() => importMenu().then((m) => m?.enabled)).toBe(true);
});

test('keeps Import and Model menus disabled while the picker is open', async () => {
  await ctx.app.evaluate(({ dialog }) => {
    const g = /** @type {any} */ (globalThis);
    g.__pickerOptions = [];
    /** @type {any} */ (dialog).showOpenDialog = async (
      /** @type {any} */ _win,
      /** @type {any} */ options
    ) => {
      g.__pickerOptions.push(options);
      await new Promise((resolve) => {
        g.__releasePicker = resolve;
      });
      return { canceled: true, filePaths: [] };
    };
  });
  const menuStates = async () => {
    const items = await ctx.app.evaluate(
      () => /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray())
    );
    return Object.fromEntries(
      items
        .filter((i) => ['Import', 'Model', 'Voice model', 'Speaking voice'].includes(i.label))
        .map((i) => [i.label, i.enabled])
    );
  };
  try {
    await clickImport('Avatar model folder…');
    await expect.poll(async () => (await pickerOptions()).length).toBe(1);
    const during = await menuStates();
    expect(during.Import).toBe(false);
    expect(during.Model).toBe(false);
    expect(Object.values(during).every((enabled) => enabled === false)).toBe(true);
  } finally {
    await ctx.app.evaluate(() => /** @type {any} */ (globalThis).__releasePicker?.());
  }
  await expect.poll(async () => (await menuStates()).Import).toBe(true);
});

test('lists a voice copied into models/voices without a restart', async () => {
  const builds = () =>
    ctx.app.evaluate(
      () => /** @type {number} */ (/** @type {any} */ (globalThis).__echanTrayBuilds())
    );
  const before = await builds();
  const dir = path.join(home, 'models', 'voices');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'manual.voice.gguf'), voiceHeader('drama3-voice'));
  // The models/voices watcher rebuilds the tray menu on its own.
  await expect.poll(builds).toBeGreaterThan(before);
  const speakItems = async () => {
    const items = await ctx.app.evaluate(
      () => /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray())
    );
    const item = items.find((i) => i.label === 'Speaking voice');
    return item ? item.submenu.map((/** @type {any} */ s) => s.label) : [];
  };
  await expect.poll(speakItems).toContain('manual');
});

test('stops rebuilding when models/voices is deleted and picks it up after recreation', async () => {
  const builds = () =>
    ctx.app.evaluate(
      () => /** @type {number} */ (/** @type {any} */ (globalThis).__echanTrayBuilds())
    );
  const speakItems = async () => {
    const items = await ctx.app.evaluate(
      () => /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray())
    );
    const item = items.find((i) => i.label === 'Speaking voice');
    return item ? item.submenu.map((/** @type {any} */ s) => s.label) : [];
  };
  const dir = path.join(home, 'models', 'voices');
  expect(existsSync(dir)).toBe(true);
  rmSync(dir, { recursive: true, force: true });
  // The watcher closes itself when the folder vanishes; no rename storm rebuilds the menu.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const settled = await builds();
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(await builds()).toBe(settled);
  expect(await speakItems()).not.toContain('manual');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'again.voice.gguf'), voiceHeader('drama3-voice'));
  await expect.poll(speakItems).toContain('again');
});

test('re-arms watchers after immediate delete+recreate, rename, and models/ recreation', async () => {
  const builds = () =>
    ctx.app.evaluate(
      () => /** @type {number} */ (/** @type {any} */ (globalThis).__echanTrayBuilds())
    );
  const speakItems = async () => {
    const items = await ctx.app.evaluate(
      () => /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray())
    );
    const item = items.find((i) => i.label === 'Speaking voice');
    return item ? item.submenu.map((/** @type {any} */ s) => s.label) : [];
  };
  const settled = async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const before = await builds();
    await new Promise((resolve) => setTimeout(resolve, 400));
    return (await builds()) === before;
  };
  const dir = path.join(home, 'models', 'voices');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'rapid.voice.gguf'), voiceHeader('drama3-voice'));
  await expect.poll(speakItems).toContain('rapid');
  expect(await settled()).toBe(true);

  try {
    renameSync(dir, path.join(home, 'voices-bak'));
  } catch {
    // Windows refuses to rename a directory that is still being watched; recreate it instead.
    rmSync(dir, { recursive: true, force: true });
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'moved.voice.gguf'), voiceHeader('drama3-voice'));
  await expect.poll(speakItems).toContain('moved');
  // A later write proves the watcher was re-armed on the new folder.
  writeFileSync(path.join(dir, 'moved2.voice.gguf'), voiceHeader('drama3-voice'));
  await expect.poll(speakItems).toContain('moved2');

  const models = path.join(home, 'models');
  rmSync(models, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'reborn.voice.gguf'), voiceHeader('drama3-voice'));
  await expect.poll(speakItems).toContain('reborn');
  writeFileSync(path.join(dir, 'reborn2.voice.gguf'), voiceHeader('drama3-voice'));
  await expect.poll(speakItems).toContain('reborn2');
  expect(await settled()).toBe(true);
});

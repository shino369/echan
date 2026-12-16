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
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { request } from '../src/shared/client.js';
import { MODEL, launch } from './helpers.js';

test.describe.configure({ mode: 'serial' });

/** @type {Awaited<ReturnType<typeof launch>>} */
let ctx;
let home = '';

const MODEL_FILES = ['p2l.js', 'p2l_runtime.wasm', 'rig.json', 'rig.p2lrt', 'web_ui.json'];

/**
 * Copies the test model's files (the two big ones hardlinked when the volume allows) into a
 * library folder, tagging rig.json with its name so the reloaded page proves which folder it read.
 */
function addModel(/** @type {string} */ name) {
  const dir = path.join(home, 'models', name);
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
const loadedModel = (/** @type {string} */ name) =>
  ctx.page.waitForFunction((/** @type {string} */ n) => {
    const rig = /** @type {any} */ (/** @type {any} */ (window).__echan)?.rig;
    return rig && (rig._model === n || Boolean(/** @type {any} */ (window).__echanError));
  }, name);

const config = () => JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8'));
const health = async () =>
  (await request({ socketPath: ctx.sock, token: ctx.token, path: '/v1/health' })).json;

/** [[name, checked]] of the tray Model submenu, or null when it is missing. */
async function modelItems() {
  const items = await ctx.app.evaluate(
    () => /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray())
  );
  const submenu = items.find((i) => i.label === 'Model');
  return submenu ? submenu.submenu.map((/** @type {any} */ s) => [s.label, s.checked]) : null;
}

const trayLabels = async () =>
  (
    await ctx.app.evaluate(
      () => /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray())
    )
  ).map((/** @type {any} */ i) => i.label);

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
    child.once('exit', (code) => resolve({ code, out, err }));
  });
}

test.beforeAll(async () => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-lib-')));
  mkdirSync(path.join(home, 'models'), { recursive: true });
  addModel('alpha');
  addModel('beta');
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: 'alpha' }));
  ctx = await launch({ ECHAN_HOME: home, ECHAN_MODEL: '' });
});
test.afterAll(async () => {
  await ctx?.app.close();
  rmSync(home, { recursive: true, force: true });
});

test('starts on config.json model and lists installed models in the tray', async () => {
  await loadedModel('alpha');
  expect(await health()).toMatchObject({
    model: path.join(home, 'models', 'alpha'),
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
  await expect.poll(() => config().model).toBe('beta');
  await expect.poll(async () => (await health()).modelName).toBe('beta');
  expect((await health()).model).toBe(path.join(home, 'models', 'beta'));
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

test('switches, lists, and refuses models from the CLI', async () => {
  const switched = await cli(['model', 'alpha']);
  expect(switched.code).toBe(0);
  expect(switched.out).toContain('model: alpha');
  await loadedModel('alpha');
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
  expect(lines).toContain('* alpha  models/alpha');
  expect(lines).toContain('  beta  models/beta');
  expect(lines.at(-1)).toBe(`models folder: ${path.join(home, 'models')}`);

  const refused = await cli(['model', 'missing']);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain('not installed');
  expect(refused.err).toMatch(/Fix: /);
  expect(config().model).toBe('alpha');
});

test('picks up a folder added by hand, and a deleted one disappears', async () => {
  addModel('gamma');
  const switched = await cli(['model', 'gamma']);
  expect(switched.code).toBe(0);
  await loadedModel('gamma');
  await expect.poll(async () => (await health()).modelName).toBe('gamma');
  expect((await health()).model).toBe(path.join(home, 'models', 'gamma'));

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

  rmSync(path.join(home, 'models', 'beta'), { recursive: true, force: true });
  const listed = await cli(['model']);
  expect(listed.out).toContain('* gamma  models/gamma');
  expect(listed.out).not.toContain('beta');
  const gone = await cli(['model', 'beta']);
  expect(gone.code).toBe(1);
  expect(gone.err).toContain('not installed');
});

test('keeps the previous model when a model fails to load', async () => {
  addModel('broken');
  writeFileSync(path.join(home, 'models', 'broken', 'rig.json'), '{not json');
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

import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  authTokenPath,
  avatarsDir,
  dataDir,
  ensureAuthToken,
  modelDir,
  modelsDir,
  normPath,
  readAuthToken,
  samePath,
  socketPath,
  statePath,
  userMotionsPath,
  userVoicesDir,
  validAuthToken,
} from '../src/shared/paths.js';
import { fresh } from './support.js';

const home = '/home/u';

describe('dataDir', () => {
  it('follows each platform convention', () => {
    expect(dataDir({ env: {}, platform: 'darwin', home })).toBe(
      path.join(home, 'Library', 'Application Support', 'echan')
    );
    expect(
      dataDir({ env: { APPDATA: 'C:/Users/u/AppData/Roaming' }, platform: 'win32', home })
    ).toBe(path.join('C:/Users/u/AppData/Roaming', 'echan'));
    expect(dataDir({ env: {}, platform: 'win32', home })).toBe(
      path.join(home, 'AppData', 'Roaming', 'echan')
    );
    expect(dataDir({ env: {}, platform: 'linux', home })).toBe(path.join(home, '.config', 'echan'));
    expect(dataDir({ env: { XDG_CONFIG_HOME: '/x' }, platform: 'linux', home })).toBe(
      path.join('/x', 'echan')
    );
  });

  it('prefers ECHAN_HOME', () => {
    expect(dataDir({ env: { ECHAN_HOME: '/tmp/e' }, platform: 'darwin', home })).toBe(
      path.resolve('/tmp/e')
    );
  });

  it('defaults to the running process', () => {
    expect(dataDir()).toContain('echan');
  });
});

describe('socketPath', () => {
  it('is a socket file in the data folder on Unix', () => {
    expect(socketPath({ env: { ECHAN_HOME: '/tmp/e' }, platform: 'darwin' })).toBe(
      path.join(path.resolve('/tmp/e'), 'control.sock')
    );
  });

  it('is a per-user pipe on Windows, distinct per ECHAN_HOME', () => {
    expect(socketPath({ env: { USERNAME: 'An Thony' }, platform: 'win32' })).toBe(
      '\\\\.\\pipe\\echan-An_Thony'
    );
    expect(socketPath({ env: {}, platform: 'win32', user: 'u' })).toBe('\\\\.\\pipe\\echan-u');
    expect(socketPath({ env: {}, platform: 'win32' })).toBe('\\\\.\\pipe\\echan-user');
    const a = socketPath({ env: { USERNAME: 'u', ECHAN_HOME: '/a' }, platform: 'win32' });
    const b = socketPath({ env: { USERNAME: 'u', ECHAN_HOME: '/b' }, platform: 'win32' });
    expect(a).toMatch(/^\\\\\.\\pipe\\echan-u-[0-9a-f]+$/);
    expect(a).not.toBe(b);
    const token = 'a'.repeat(64);
    expect(socketPath({ env: { USERNAME: 'u' }, platform: 'win32', token })).toBe(
      `\\\\.\\pipe\\echan-u-${'a'.repeat(12)}`
    );
  });

  it('defaults to the running process', () => {
    expect(socketPath()).toMatch(/echan/);
  });
});

describe('samePath', () => {
  it('compares resolved paths case-insensitively on Windows only', () => {
    expect(samePath('C:/Data/Models/A', 'c:\\data\\models\\a', 'win32')).toBe(true);
    expect(samePath('/Data/Models/A', '/data/models/a', 'linux')).toBe(false);
    expect(samePath('/a/b/../c', '/a/c', 'linux')).toBe(true);
    expect(normPath('C:/A/b', 'win32')).toBe(path.win32.resolve('C:/A/b').toLowerCase());
    expect(normPath('C:/A/b', 'linux')).toBe(path.posix.resolve('C:/A/b'));
  });
});

describe('auth token', () => {
  it('creates, reads, and validates a 256-bit hex token in the data folder', () => {
    const dir = fresh();
    expect(readAuthToken(dir)).toBeNull();
    const token = ensureAuthToken(dir);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(ensureAuthToken(dir)).toBe(token);
    expect(readAuthToken(dir)).toBe(token);
    expect(readFileSync(authTokenPath({ env: { ECHAN_HOME: dir } }), 'utf8')).toBe(token);
    expect(validAuthToken(`Bearer ${token}`, token)).toBe(true);
    expect(validAuthToken(`Bearer ${'0'.repeat(64)}`, token)).toBe(false);
    expect(validAuthToken('Basic abc', token)).toBe(false);
    expect(validAuthToken(undefined, token)).toBe(false);
  });

  it('recovers a corrupt auth.token atomically without leaving temp files', () => {
    const dir = fresh();
    writeFileSync(path.join(dir, 'auth.token'), 'not-a-valid-token');
    const token = ensureAuthToken(dir);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(readAuthToken(dir)).toBe(token);
    expect(readdirSync(dir)).toEqual(['auth.token']);
  });

  it('converges on one token across concurrent processes on cold start', async () => {
    const dir = fresh();
    const modUrl = pathToFileURL(path.resolve('src/shared/paths.js')).href;
    const code = `import { ensureAuthToken } from ${JSON.stringify(modUrl)}; process.stdout.write(ensureAuthToken(${JSON.stringify(dir)}));`;
    const runOne = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (err += d));
        child.on('error', reject);
        child.on('close', (status) =>
          status === 0 ? resolve(out.trim()) : reject(new Error(err || `exit ${status}`))
        );
      });
    const tokens = await Promise.all(Array.from({ length: 8 }, runOne));
    expect(new Set(tokens).size).toBe(1);
    expect(tokens[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(readAuthToken(dir)).toBe(tokens[0]);
    expect(readdirSync(dir)).toEqual(['auth.token']);
  });
});

describe('files in the data folder', () => {
  it('names the model folder, state, and user motions', () => {
    const ctx = { env: { ECHAN_HOME: '/tmp/e' } };
    expect(modelDir(ctx)).toBe(path.join(path.resolve('/tmp/e'), 'model'));
    expect(modelsDir(ctx)).toBe(path.join(path.resolve('/tmp/e'), 'models'));
    expect(avatarsDir(ctx)).toBe(path.join(path.resolve('/tmp/e'), 'models', 'avatars'));
    expect(userVoicesDir(ctx)).toBe(path.join(path.resolve('/tmp/e'), 'models', 'voices'));
    expect(statePath(ctx)).toBe(path.join(path.resolve('/tmp/e'), 'state.json'));
    expect(userMotionsPath(ctx)).toBe(path.join(path.resolve('/tmp/e'), 'motions.user.json'));
  });
});

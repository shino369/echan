import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  authTokenPath,
  dataDir,
  ensureAuthToken,
  modelDir,
  readAuthToken,
  socketPath,
  statePath,
  userMotionsPath,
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
});

describe('files in the data folder', () => {
  it('names the model folder, state, and user motions', () => {
    const ctx = { env: { ECHAN_HOME: '/tmp/e' } };
    expect(modelDir(ctx)).toBe(path.join(path.resolve('/tmp/e'), 'model'));
    expect(statePath(ctx)).toBe(path.join(path.resolve('/tmp/e'), 'state.json'));
    expect(userMotionsPath(ctx)).toBe(path.join(path.resolve('/tmp/e'), 'motions.user.json'));
  });
});

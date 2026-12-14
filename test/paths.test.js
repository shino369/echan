import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { dataDir, modelDir, socketPath, statePath, userMotionsPath } from '../src/shared/paths.js';

const home = '/home/u';

describe('dataDir', () => {
  it('follows each platform convention', () => {
    expect(dataDir({ env: {}, platform: 'darwin', home })).toBe(
      path.join(home, 'Library', 'Application Support', 'echan-desktop')
    );
    expect(
      dataDir({ env: { APPDATA: 'C:/Users/u/AppData/Roaming' }, platform: 'win32', home })
    ).toBe(path.join('C:/Users/u/AppData/Roaming', 'echan-desktop'));
    expect(dataDir({ env: {}, platform: 'win32', home })).toBe(
      path.join(home, 'AppData', 'Roaming', 'echan-desktop')
    );
    expect(dataDir({ env: {}, platform: 'linux', home })).toBe(
      path.join(home, '.config', 'echan-desktop')
    );
    expect(dataDir({ env: { XDG_CONFIG_HOME: '/x' }, platform: 'linux', home })).toBe(
      path.join('/x', 'echan-desktop')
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
  });

  it('defaults to the running process', () => {
    expect(socketPath()).toMatch(/echan/);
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

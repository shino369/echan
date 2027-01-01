import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { startCompanionIpcServer } from '../../companion/bridge/ipc.js';
import { DEFAULT_COMPANION_POLICY } from '../../src/daemon/companion.js';
import { request } from '../../src/shared/client.js';
import {
  companionPath,
  companionSocketPath,
  daemonSocketPath,
  dataDir,
  ensureAuthToken,
} from '../../src/shared/paths.js';
import { fresh } from '../support.js';

test.runIf(process.platform === 'win32').each([false, true])(
  'daemon reaches the Windows bridge with explicit home = %s',
  async (custom) => {
    const root = fresh('bridge-process-');
    const voiceDir = path.join(root, 'voice');
    // Windows child environments are case-insensitive, even when the JS object isn't.
    const inherited = { ...process.env, echan_home: path.join(root, 'inherited') };
    const env = Object.fromEntries(
      Object.entries(inherited).filter(
        ([name]) => !['APPDATA', 'ECHAN_HOME', 'ECHAN_VOICE_DIR'].includes(name.toUpperCase())
      )
    );
    env.APPDATA = root;
    env.ECHAN_VOICE_DIR = voiceDir;
    if (custom) env.ECHAN_HOME = path.join(root, 'profile');
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'ECHAN_HOME')).toEqual(
      custom ? ['ECHAN_HOME'] : []
    );
    const home = dataDir({ env });
    mkdirSync(home, { recursive: true });
    mkdirSync(voiceDir);
    const policy = { ...DEFAULT_COMPANION_POLICY, enabled: true };
    writeFileSync(companionPath({ env }), JSON.stringify(policy));
    const token = ensureAuthToken(home);
    const getPolicy = vi.fn(() => ({ policy, connected: false }));
    const bridge = await startCompanionIpcServer({
      token,
      socketPath: companionSocketPath({ env, token }),
      handlers: { getPolicy },
    });
    const daemon = spawn(process.execPath, ['src/daemon/main.js'], {
      env,
      stdio: 'ignore',
      windowsHide: true,
    });
    const exit = once(daemon, 'exit');
    try {
      await vi.waitFor(
        async () => {
          const result = await request({
            socketPath: daemonSocketPath({ env, token }),
            token,
            method: 'POST',
            path: '/v1/exit',
            json: {},
          });
          expect(result.status).toBe(200);
        },
        { timeout: 5000 }
      );
      await exit;
      expect(getPolicy).toHaveBeenCalled();
    } finally {
      if (daemon.exitCode === null) daemon.kill();
      await bridge.close();
    }
  },
  10000
);

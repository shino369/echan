// A daemon started before the config layout changed must stop before its legacy voice config is
// renamed, or it keeps running on fallback defaults. Drive that upgrade path over a real socket.
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { request } from '../src/shared/client.js';
import { daemonSocketPath, readAuthToken } from '../src/shared/paths.js';

test('stops a running daemon before migrating the legacy voice config', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-mig-')));
  const home = path.join(root, 'home');
  const voiceDir = path.join(root, 'voice');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(voiceDir, { recursive: true });
  const env = { ...process.env, ECHAN_HOME: home, ECHAN_VOICE_DIR: voiceDir };
  const daemon = spawn(process.execPath, [path.resolve('src/daemon/main.js')], {
    env,
    stdio: 'ignore',
  });
  let exited = false;
  const daemonExit = new Promise((resolve) =>
    daemon.once('exit', () => {
      exited = true;
      resolve(undefined);
    })
  );
  try {
    const authDeadline = Date.now() + 10_000;
    while (!existsSync(path.join(home, 'auth.token')) && Date.now() < authDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const token = readAuthToken(home);
    expect(token).not.toBeNull();
    const socketPath = daemonSocketPath({ env, token });
    let pid = 0;
    const deadline = Date.now() + 10_000;
    while (!pid && Date.now() < deadline) {
      try {
        const res = await request({ socketPath, path: '/v1/status', token });
        if (res.status === 200 && typeof res.json?.pid === 'number') pid = res.json.pid;
      } catch {
        // not listening yet
      }
      if (!pid) await new Promise((r) => setTimeout(r, 25));
    }
    expect(pid).toBe(daemon.pid);

    const legacy = path.join(voiceDir, 'config.json');
    writeFileSync(legacy, JSON.stringify({ model: 'irodori-tts-v5', voice: 'echan' }));
    const cli = spawn(process.execPath, [path.resolve('cli/echan.js'), 'voice', 'help'], {
      env,
      stdio: 'ignore',
    });
    const code = await new Promise((resolve, reject) => {
      cli.once('error', reject);
      cli.once('exit', (value) => resolve(value));
    });
    expect(code).toBe(0);

    await Promise.race([
      daemonExit,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('daemon is still running')), 5000)
      ),
    ]);
    expect(exited).toBe(true);
    expect(JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8')).tts).toMatchObject({
      model: 'irodori-tts-v5',
      voice: 'echan',
    });
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(`${legacy}.migrated`)).toBe(true);
  } finally {
    if (!exited) daemon.kill();
    await daemonExit;
  }
});

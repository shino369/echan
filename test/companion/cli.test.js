import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createCompanionIpcClient } from '../../companion/bridge/ipc.js';
import { readCompanionStatus } from '../../src/main/companion.js';
import { runCompanion } from '../../cli/companion.js';
import * as store from '../../src/daemon/companion-store.js';
import { startCompanionBridge } from '../../companion/bridge/bridge.js';
import {
  companionDevicesPath,
  companionPath,
  companionSocketPath,
  ensureAuthToken,
} from '../../src/shared/paths.js';
import { captureIo, fresh } from '../support.js';

describe('echan companion CLI (2e)', () => {
  /** @type {Array<() => Promise<void>>} */
  const closers = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  test('only auto-shares new sessions and keeps manual exclusions and single-session choices', async () => {
    const env = { ...process.env, ECHAN_HOME: fresh('sharing-') };
    const token = ensureAuthToken(env.ECHAN_HOME);
    const socketPath = companionSocketPath({ env, token });
    const start = async () =>
      startCompanionBridge({
        policyFile: companionPath({ env }),
        devicesFile: companionDevicesPath({ env }),
        ipcSocketPath: socketPath,
        ipcToken: token,
        secureCookie: false,
        log: vi.fn(),
      });
    let bridge = await start();
    closers.push(() => bridge.close());
    const ipc = createCompanionIpcClient({
      token,
      socketPath,
      initialPolicy: bridge.getPolicy(),
      log: vi.fn(),
    });
    const run = (/** @type {string[]} */ args) => runCompanion(args, { ...captureIo().deps, env });
    const a = { key: 'codex:old', label: 'repo · codex' };
    const b = { key: 'agy:new', label: 'site · agy' };
    const c = { key: 'dsh:third', label: 'code · dsh' };
    expect(await ipc.refreshPolicy(a)).toBe(true);
    expect((await readCompanionStatus({ env })).candidates).toEqual([a]);
    expect(bridge.getPolicy()).toMatchObject({ autoShareNew: false, sharedSessions: [] });
    expect(await run(['auto-share', 'maybe'])).toBe(2);
    expect(await run(['session', 'on'])).toBe(2);
    expect(await run(['session', 'on', 'unknown:fake'])).toBe(1);
    const privateKey = { key: 'claude:keep-private', label: 'private' };
    await ipc.refreshPolicy(privateKey);
    expect(await run(['session', 'off', privateKey.key])).toBe(0);
    await bridge.close();
    bridge = await start();
    expect(bridge.getPolicy().excludedSessions).toContain(privateKey.key);
    expect(await ipc.refreshPolicy(a)).toBe(true);
    expect((await readCompanionStatus({ env })).candidates).toEqual([a]);
    expect(await run(['auto-share', 'on'])).toBe(0);
    expect(bridge.getPolicy().excludedSessions).toContain(a.key);
    await ipc.refreshPolicy(a);
    await ipc.refreshPolicy(privateKey);
    await ipc.refreshPolicy(b);
    expect(ipc.getPolicy()).toMatchObject({ selectionMode: 'all-shared', sharedSessions: [b.key] });
    expect(await run(['session', 'on', a.key])).toBe(0);
    expect(await run(['select', a.key])).toBe(0);
    await ipc.refreshPolicy(c);
    expect(ipc.getPolicy()).toMatchObject({
      selectionMode: 'single',
      selectedSession: a.key,
      sharedSessions: [b.key, a.key, c.key],
    });
    expect(await run(['session', 'off', b.key])).toBe(0);
    await ipc.refreshPolicy(b);
    expect(ipc.getPolicy().sharedSessions).toEqual([a.key, c.key]);
    expect(await run(['share', a.key])).toBe(0);
    await bridge.close();
    bridge = await start();
    for (const s of [b, c]) await ipc.refreshPolicy(s);
    expect(ipc.getPolicy()).toMatchObject({ autoShareNew: true, sharedSessions: [a.key] });
    expect(await run(['auto-share', 'off'])).toBe(0);
    await ipc.refreshPolicy({ key: 'new:disabled', label: 'disabled' });
    expect(ipc.getPolicy()).toMatchObject({ autoShareNew: false, sharedSessions: [a.key] });
    expect(await run(['session', 'off', a.key])).toBe(0);
    expect(bridge.getPolicy()).toMatchObject({ selectedSession: null, sharedSessions: [] });
    await bridge.close();
    expect(await run(['auto-share', 'on'])).toBe(1);
    expect(await run(['share', c.key])).toBe(0);
    expect(await run(['share'])).toBe(0);
    bridge = await start();
    expect(await run(['auto-share', 'on'])).toBe(0);
    await ipc.refreshPolicy(c);
    expect(ipc.getPolicy().sharedSessions).toEqual([]);
    const io = captureIo();
    expect(
      await runCompanion(['session', 'on', c.key], {
        ...io.deps,
        env,
        request: vi.fn().mockResolvedValue({ status: 500, json: {} }),
      })
    ).toBe(1);
    expect(io.err.join(' ')).toContain('Failed to update sharing');
  });

  test('manages explicit reply permission only through the local bridge', async () => {
    const env = { ...process.env, ECHAN_HOME: fresh('replies-') };
    ensureAuthToken(env.ECHAN_HOME);
    const io = captureIo();
    const request = vi.fn();
    const deps = { ...io.deps, env, request };
    const target = 'codex:01234567-1234-1234-1234-abcdefabcdef';
    const device = 'dev-abcd';
    for (const args of [[], ['off', 'other'], ['allow', device], ['allow', device, 'agy:1']]) {
      expect(await runCompanion(['replies', ...args], deps)).toBe(2);
    }
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce({ status: 200, json: { ok: true, expiresAt: 100000 } });
    expect(await runCompanion(['replies', 'allow', device, target], deps)).toBe(0);
    expect(request.mock.calls[0][0]).toMatchObject({
      path: '/v1/admin/replies-allow',
      json: { deviceId: device, sessionKey: target },
    });
    request.mockResolvedValueOnce({ status: 200, json: { ok: true } });
    expect(await runCompanion(['replies', 'off'], deps)).toBe(0);
    expect(request.mock.calls[1][0]).toMatchObject({ path: '/v1/admin/replies-off' });
    request.mockResolvedValueOnce({ status: 400, json: { ok: false, error: 'not shared' } });
    expect(await runCompanion(['replies', 'allow', device, target], deps)).toBe(1);
    expect(io.err.join(' ')).toContain('not shared');
    expect(await runCompanion(['replies', 'allow-desktop', device, 'agy:test'], deps)).toBe(2);
    request.mockResolvedValueOnce({ status: 200, json: { ok: true, expiresAt: 100000 } });
    expect(await runCompanion(['replies', 'allow-desktop', device, target], deps)).toBe(0);
    expect(request.mock.calls.at(-1)?.[0]).toMatchObject({
      path: '/v1/admin/replies-allow-desktop',
      timeoutMs: 16000,
      json: { deviceId: device, sessionKey: target },
    });
    expect(io.out.join(' ')).toContain('later');
    request.mockRejectedValueOnce(Error('offline'));
    expect(await runCompanion(['replies', 'allow', device, target], deps)).toBe(1);
  });

  test('a fresh profile never contacts an unauthenticated endpoint', async () => {
    const env = { ...process.env, ECHAN_HOME: fresh('fresh-comp-') };
    const io = captureIo();
    const request = vi.fn().mockResolvedValue({ status: 200, json: { ok: true, running: true } });
    const deps = { ...io.deps, env, request };
    expect(await runCompanion(['status'], deps)).toBe(0);
    expect(request).not.toHaveBeenCalled();
    expect(JSON.parse(io.out[0]).running).toBe(false);
    expect(await runCompanion(['stop'], deps)).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });

  test('a start retry cannot replace the credential of an existing profile', async () => {
    const env = { ...process.env, ECHAN_HOME: fresh('comp-retry-') };
    const fs = await import('node:fs');
    fs.writeFileSync(companionPath({ env }), '{"enabled":true,"route":"hold","routeGen":1}');
    const io = captureIo();
    const spawn = vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }));
    const request = vi.fn().mockResolvedValue({ status: 200, json: { policy: { route: 'pc' } } });
    const deps = { ...io.deps, env, request, spawn: /** @type {any} */ (spawn) };
    expect(await runCompanion(['start'], deps)).toBe(1);
    expect(spawn).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(env.ECHAN_HOME, 'auth.token'))).toBe(false);
    expect(await runCompanion(['stop'], deps)).toBe(1);
    expect(request).not.toHaveBeenCalled();
    expect(io.out).toEqual([]);
  });

  test('a transient policy read error with no credential cannot authorize an offline edit', async () => {
    const env = { ...process.env, ECHAN_HOME: fresh('comp-transient-') };
    const fs = await import('node:fs');
    const file = companionPath({ env });
    const before = '{"enabled":true,"route":"hold","routeGen":1,"sharedSessions":["agy:x"]}';
    fs.writeFileSync(file, before);
    const load = vi.spyOn(store, 'loadCompanionPolicy').mockReturnValueOnce({
      ...store.loadCompanionPolicy(file),
      ok: false,
      error: 'EBUSY',
    });
    try {
      const io = captureIo();
      expect(await runCompanion(['share'], { ...io.deps, env })).toBe(1);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(io.out).toEqual([]);
    } finally {
      load.mockRestore();
    }
  });

  test('lost credentials cannot turn a live bridge into an offline profile', async () => {
    const env = { ...process.env, ECHAN_HOME: fresh('comp-lost-') };
    // The running process still has its startup credential in memory.
    const token = 'a'.repeat(64);
    const onExit = vi.fn();
    const bridge = await startCompanionBridge({
      policyFile: companionPath({ env }),
      devicesFile: companionDevicesPath({ env }),
      ipcSocketPath: companionSocketPath({ env, token }),
      ipcToken: token,
      secureCookie: false,
      log: vi.fn(),
      onExit,
    });
    closers.push(bridge.close);
    const io = captureIo();
    const request = vi.fn();
    const fs = await import('node:fs');
    const before = fs.readFileSync(companionPath({ env }), 'utf8');
    for (const args of [['stop'], ['status'], ['share'], ['route', 'hold'], ['captions', 'off']]) {
      expect(await runCompanion(args, { ...io.deps, env, request })).toBe(1);
    }
    expect(onExit).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(io.out).toEqual([]);
    expect(fs.readFileSync(companionPath({ env }), 'utf8')).toBe(before);
  });

  test('stop requires a positive exit acknowledgement', async () => {
    const env = { ...process.env, ECHAN_HOME: fresh('stop-comp-') };
    ensureAuthToken(env.ECHAN_HOME);
    const io = captureIo();
    const request = vi.fn().mockResolvedValue({ status: 200, json: { ok: false } });
    expect(await runCompanion(['stop'], { ...io.deps, env, request })).toBe(1);
    expect(io.out).toEqual([]);
    expect(io.err.join(' ')).toContain('confirm');
  });

  test('a damaged credential cannot be mistaken for a stopped bridge', async () => {
    const dir = fresh('broken-profile-');
    const env = { ...process.env, ECHAN_HOME: dir };
    const fs = await import('node:fs');
    fs.mkdirSync(path.join(dir, 'auth.token'));
    const io = captureIo();
    for (const args of [
      ['status'],
      ['stop'],
      ['route', 'hold'],
      ['share'],
      ['select', 'all'],
      ['captions', 'off'],
    ]) {
      expect(await runCompanion(args, { ...io.deps, env })).toBe(1);
    }
    expect(fs.existsSync(companionPath({ env }))).toBe(false);
    expect(io.out).toEqual([]);
  });

  test('does not report offline sharing success on an ambiguous transport failure', async () => {
    const env = { ...process.env, ECHAN_HOME: fresh('ipc-') };
    ensureAuthToken(env.ECHAN_HOME);
    const io = captureIo();
    const request = vi.fn().mockRejectedValue(new Error('timed out'));
    const deps = { ...io.deps, env, request };
    for (const args of [
      ['share'],
      ['stop'],
      ['status'],
      ['route', 'hold'],
      ['route', 'pc'],
      ['select', 'all'],
      ['captions', 'off'],
    ]) {
      expect(await runCompanion(args, deps)).toBe(1);
    }
    expect(io.out.join(' ')).not.toContain('offline');
    expect(io.err.join(' ')).toContain('confirm');
  });

  test('prints help, reports offline status, and allows offline route/share/select/captions without Electron', async () => {
    const dir = fresh('cli-comp-off-');
    const env = { ...process.env, ECHAN_HOME: dir };
    const t0 = captureIo();
    expect(await runCompanion(['help'], { ...t0.deps, env })).toBe(0);
    expect(t0.out.join('\n')).toContain('echan companion');

    const t1 = captureIo();
    expect(await runCompanion(['status'], { ...t1.deps, env })).toBe(0);
    expect(JSON.parse(t1.out.join('\n'))).toMatchObject({
      ok: true,
      running: false,
      present: false,
    });

    const t2 = captureIo();
    expect(await runCompanion(['share', 'agy:a', 'codex:b'], { ...t2.deps, env })).toBe(0);
    expect(await runCompanion(['select', 'agy:a'], { ...t2.deps, env })).toBe(0);
    expect(await runCompanion(['select', 'all'], { ...t2.deps, env })).toBe(0);
    expect(await runCompanion(['captions', 'off'], { ...t2.deps, env })).toBe(0);
    expect(await runCompanion(['route', 'hold'], { ...t2.deps, env })).toBe(0);
    expect(await runCompanion(['route', 'pc'], { ...t2.deps, env })).toBe(0);

    // Phone route refused offline.
    const t3 = captureIo();
    expect(await runCompanion(['route', 'phone'], { ...t3.deps, env })).toBe(1);
    expect(t3.err.join('\n')).toMatch(/not running/);

    // Invalid subcommands / args return exit 2.
    expect(await runCompanion(['bogus'], { ...t3.deps, env })).toBe(2);
    expect(await runCompanion(['revoke'], { ...t3.deps, env })).toBe(2);
    expect(await runCompanion(['route', 'speaker'], { ...t3.deps, env })).toBe(2);
    expect(await runCompanion(['select'], { ...t3.deps, env })).toBe(2);
    expect(await runCompanion(['captions', 'maybe'], { ...t3.deps, env })).toBe(2);
    expect(await runCompanion(['stop'], { ...t3.deps, env })).toBe(0);
  });

  test('manages live bridge over user-only IPC: status, pair, approve, devices, share, select, captions, revoke, stop', async () => {
    const dir = fresh('cli-comp-live-');
    const env = { ...process.env, ECHAN_HOME: dir };
    const token = ensureAuthToken(dir);
    let exitCalled = false;
    const bridge = await startCompanionBridge({
      policyFile: companionPath({ env }),
      devicesFile: companionDevicesPath({ env }),
      ipcSocketPath: companionSocketPath({ env, token }),
      ipcToken: token,
      secureCookie: false,
      log: vi.fn(),
      onExit: () => {
        exitCalled = true;
      },
    });
    closers.push(bridge.close);

    const tStatus = captureIo();
    expect(await runCompanion(['status'], { ...tStatus.deps, env })).toBe(0);
    expect(JSON.parse(tStatus.out.join('\n'))).toMatchObject({ ok: true, connected: false });

    const tPair = captureIo();
    expect(await runCompanion(['pair'], { ...tPair.deps, env })).toBe(0);
    const codeMatch = tPair.out.join('\n').match(/Pairing code: ([0-9a-f]+)/);
    expect(codeMatch).toBeTruthy();

    // Device claims pairing, then CLI approves it without needing claimId argument.
    const claimRes = await fetch(`${bridge.url}/api/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: bridge.url },
      body: JSON.stringify({ code: codeMatch?.[1], deviceName: 'Pixel 8a' }),
    });
    expect(claimRes.status).toBe(200);

    const tApp = captureIo();
    expect(await runCompanion(['approve'], { ...tApp.deps, env })).toBe(0);
    expect(tApp.out.join('\n')).toContain('Pixel 8a');

    const tDev = captureIo();
    expect(await runCompanion(['devices'], { ...tDev.deps, env })).toBe(0);
    const devices = JSON.parse(tDev.out.join('\n'));
    expect(devices).toHaveLength(1);

    const tOps = captureIo();
    expect(await runCompanion(['share', 'agy:a'], { ...tOps.deps, env })).toBe(0);
    expect(await runCompanion(['select', 'agy:a'], { ...tOps.deps, env })).toBe(0);
    expect(await runCompanion(['captions', 'off'], { ...tOps.deps, env })).toBe(0);
    expect(await runCompanion(['route', 'hold'], { ...tOps.deps, env })).toBe(0);
    expect(await runCompanion(['revoke', devices[0].id], { ...tOps.deps, env })).toBe(0);
    expect(await runCompanion(['stop'], { ...tOps.deps, env })).toBe(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(exitCalled).toBe(true);
    expect(path.basename(companionPath({ env }))).toBe('companion.json');

    // Non-200 bridge responses (both with and without error payload) return exit code 1 across admin commands.
    for (const failReq of [
      vi.fn(async () => ({ status: 400, json: { ok: false, error: 'denied' } })),
      vi.fn(async () => ({ status: 500, json: null })),
    ]) {
      const tf = captureIo();
      for (const argv of [
        ['stop'],
        ['pair'],
        ['approve', 'claim-123'],
        ['devices'],
        ['revoke', 'dev-1'],
        ['route', 'phone'],
        ['share', 'agy:a'],
        ['select', 'agy:a'],
        ['captions', 'on'],
      ]) {
        expect(
          await runCompanion(argv, { ...tf.deps, env, request: /** @type {any} */ (failReq) })
        ).toBe(1);
      }
      expect(
        await runCompanion(['status'], { ...tf.deps, env, request: /** @type {any} */ (failReq) })
      ).toBe(1);
    }
    const tf = captureIo();
    // Empty share offline prints "(none)"
    expect(await runCompanion(['share'], { ...tf.deps, env })).toBe(0);
  });

  test('offline policy commands preserve corrupt files until explicit recovery', async () => {
    const tf = captureIo();
    const fs = await import('node:fs');
    const badDir = fresh('cli-corrupt-');
    const badEnv = { ...process.env, ECHAN_HOME: badDir };
    fs.writeFileSync(companionPath({ env: badEnv }), '{corrupt');
    for (const args of [
      ['share', 'agy:a'],
      ['select', 'all'],
      ['captions', 'off'],
      ['route', 'pc'],
    ]) {
      expect(await runCompanion(args, { ...tf.deps, env: badEnv })).toBe(1);
      expect(fs.readFileSync(companionPath({ env: badEnv }), 'utf8')).toBe('{corrupt');
    }
    expect(tf.err.join(' ')).toContain('route pc --force');
    expect(await runCompanion(['route', 'hold'], { ...tf.deps, env: badEnv })).toBe(1);
    expect(await runCompanion(['route', 'pc', '--force'], { ...tf.deps, env: badEnv })).toBe(0);
  });
});

import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { runCompanion } from '../../cli/companion.js';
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
      ).toBe(0);
    }
    const tf = captureIo();
    // Empty share offline prints "(none)"
    expect(await runCompanion(['share'], { ...tf.deps, env })).toBe(0);
    const fs = await import('node:fs');
    const badDir = fresh('cli-corrupt-');
    const badEnv = { ...process.env, ECHAN_HOME: badDir };
    fs.writeFileSync(companionPath({ env: badEnv }), '{corrupt');
    expect(await runCompanion(['route', 'hold'], { ...tf.deps, env: badEnv })).toBe(1);
    expect(await runCompanion(['route', 'pc', '--force'], { ...tf.deps, env: badEnv })).toBe(0);
  });
});

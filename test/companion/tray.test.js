import fs from 'node:fs';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { startCompanionBridge } from '../../companion/bridge/bridge.js';
import {
  companionDevicesPath,
  companionPath,
  companionSocketPath,
  ensureAuthToken,
} from '../../src/shared/paths.js';
import { normalizeCompanionPolicy } from '../../src/daemon/companion.js';
import { saveCompanionPolicy } from '../../src/daemon/companion-store.js';
import {
  companionMenuItems,
  emptyCompanionStatus,
  readCompanionStatus,
  runCompanionTrayAction,
} from '../../src/main/companion.js';
import { fresh } from '../support.js';

describe('Electron tray Companion submenu (2e)', () => {
  /** @type {Array<() => Promise<void>>} */
  const closers = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  test('never requests live status with a missing or unreadable credential', async () => {
    const env = { ...process.env, ECHAN_HOME: fresh('tray-profile-') };
    saveCompanionPolicy(companionPath({ env }), normalizeCompanionPolicy({ enabled: true }));
    const request = vi.fn().mockResolvedValue({ status: 200, json: { ok: true } });
    for (const damaged of [false, true]) {
      if (damaged) fs.mkdirSync(`${env.ECHAN_HOME}/auth.token`);
      const status = await readCompanionStatus({ env, request });
      expect(status).toMatchObject({ running: false, present: true });
      const onAction = vi.fn();
      const items = companionMenuItems({ status, busy: false, onAction });
      const sub = /** @type {any[]} */ (items[0].submenu);
      expect(sub[0].label).toContain('Unconfirmed');
      expect(sub.filter((i) => i.enabled).map((i) => i.label)).toEqual(['Refresh status']);
      sub.at(-1).click();
      expect(onAction).toHaveBeenCalledWith({ kind: 'refresh' });
      expect(request).not.toHaveBeenCalled();
    }
  });

  test('readCompanionStatus makes zero IPC calls when companion.json is absent, reads offline policy when stopped, and reads live status when running', async () => {
    const dir = fresh('tray-status-');
    const env = { ...process.env, ECHAN_HOME: dir };
    const reqSpy = vi.fn();

    // Absent companion.json -> zero IPC calls (T01)
    const absent = await readCompanionStatus({ env, request: /** @type {any} */ (reqSpy) });
    expect(reqSpy).not.toHaveBeenCalled();
    expect(absent).toMatchObject({
      running: false,
      present: false,
      connected: false,
      policy: { enabled: false, route: 'pc' },
    });

    // Persisted policy with bridge stopped -> offline fail-closed read (phone -> hold)
    const policyFile = companionPath({ env });
    saveCompanionPolicy(
      policyFile,
      normalizeCompanionPolicy({
        enabled: true,
        route: 'phone',
        desiredRoute: 'phone',
        routeGen: 4,
      })
    );
    const offline = await readCompanionStatus({ env });
    expect(offline).toMatchObject({
      running: false,
      present: true,
      connected: false,
      policy: { enabled: true, route: 'hold' },
    });

    // Corrupt policy file with bridge stopped -> fail closed on hold
    fs.writeFileSync(policyFile, '{corrupt');
    const corrupt = await readCompanionStatus({ env });
    expect(corrupt).toMatchObject({
      running: false,
      present: true,
      policy: { enabled: true, route: 'hold' },
    });

    // Live bridge running -> returns full live IPC status
    fs.unlinkSync(policyFile);
    const token = ensureAuthToken(dir);
    const bridge = await startCompanionBridge({
      policyFile,
      devicesFile: companionDevicesPath({ env }),
      ipcSocketPath: companionSocketPath({ env, token }),
      ipcToken: token,
      secureCookie: false,
      log: vi.fn(),
    });
    closers.push(bridge.close);

    const live = await readCompanionStatus({ env });
    expect(live).toMatchObject({
      running: true,
      connected: false,
      url: bridge.url,
      policy: { enabled: true, route: 'pc' },
    });

    // Non-200 IPC response falls back cleanly to offline status; minimal 200 payload defaults safely
    const non200 = await readCompanionStatus({
      env,
      request: /** @type {any} */ (vi.fn(async () => ({ status: 500, json: null }))),
    });
    expect(non200).toMatchObject({ running: false, unconfirmed: true });
    const minimal = await readCompanionStatus({
      env,
      request: /** @type {any} */ (vi.fn(async () => ({ status: 200, json: { ok: true } }))),
    });
    expect(minimal).toMatchObject({
      running: true,
      url: null,
      connected: false,
      peers: [],
      devices: [],
      inboxCount: 0,
    });
  });

  test('companionMenuItems builds accurate stopped, waiting, pending-approval, connected, and busy tray submenus', () => {
    /** @type {any[]} */
    const actions = [];
    const onAction = (/** @type {any} */ a) => actions.push(a);

    // 1. Stopped state
    const stoppedItems = companionMenuItems({
      status: {
        running: false,
        present: false,
        url: null,
        connected: false,
        peers: [],
        policy: normalizeCompanionPolicy(null),
        pairing: null,
        devices: [],
        inboxCount: 0,
      },
      busy: false,
      onAction,
    });
    expect(stoppedItems).toHaveLength(1);
    const subStopped = /** @type {any[]} */ (stoppedItems[0].submenu);
    expect(subStopped[0].label).toContain('Stopped');
    const startItem = subStopped.find((i) => i.label === 'Start Companion');
    const serveItem = subStopped.find((i) => i.label === 'Start Companion (Tailscale :8444)');
    expect(startItem?.enabled).toBe(true);
    expect(serveItem?.enabled).toBe(true);
    startItem.click();
    serveItem.click();
    const routeMenuStopped = subStopped.find((i) => i.label === 'Audio route');
    expect(routeMenuStopped.submenu.find((/** @type {any} */ r) => r.label === 'PC').enabled).toBe(
      true
    );
    expect(
      routeMenuStopped.submenu.find((/** @type {any} */ r) => r.label === 'Phone').enabled
    ).toBe(false);
    expect(
      routeMenuStopped.submenu.find((/** @type {any} */ r) => r.label === 'Both').enabled
    ).toBe(false);
    // Clicking already-checked PC is a no-op so desktop-only installs do not write companion.json (r1-3).
    routeMenuStopped.submenu.find((/** @type {any} */ r) => r.label === 'PC').click();
    expect(actions.filter((a) => a.kind === 'route')).toEqual([]);

    // 2. Running + connected + pending pairing claim + 1 active & 1 revoked device
    const connectedItems = companionMenuItems({
      status: {
        running: true,
        present: true,
        url: 'https://host.ts.net:8444',
        connected: true,
        peers: [{ id: 'dev-1', name: 'Pixel 8a' }],
        policy: normalizeCompanionPolicy({
          enabled: true,
          route: 'phone',
          desiredRoute: 'phone',
          routeGen: 2,
          captions: true,
        }),
        pairing: {
          confirmCode: '123-456',
          expiresAt: Date.now() + 60_000,
          claim: { claimId: 'cl-1', deviceName: 'Pixel Tablet' },
        },
        devices: [
          { id: 'dev-1', name: 'Pixel 8a', createdAt: 1, revokedAt: null },
          { id: 'dev-old', name: 'Old Phone', createdAt: 1, revokedAt: 2 },
        ],
        inboxCount: 3,
      },
      busy: false,
      onAction,
    });
    const subConn = /** @type {any[]} */ (connectedItems[0].submenu);
    expect(subConn[0].label).toContain('Pixel 8a');
    expect(subConn[0].label).toContain('PHONE');
    subConn
      .find((i) => i.label === 'Audio route')
      .submenu.find((/** @type {any} */ r) => r.label === 'PC')
      .click();
    subConn.find((i) => i.label === 'Stop Companion').click();
    subConn.find((i) => i.label === 'Pair new device…').click();
    const approveItem = subConn.find((i) => i.label?.includes('Approve "Pixel Tablet"'));
    expect(approveItem).toBeTruthy();
    approveItem.click();
    const captionsItem = subConn.find((i) => i.label === 'Send captions');
    expect(captionsItem.checked).toBe(true);
    captionsItem.click();
    const devicesMenu = subConn.find((i) => i.label === 'Paired devices');
    expect(devicesMenu.submenu).toHaveLength(1);
    expect(devicesMenu.submenu[0].label).toContain('Pixel 8a');
    devicesMenu.submenu[0].click();
    subConn.find((i) => i.label === 'Refresh status').click();

    // 3. Running + waiting (no peers) + busy disables actions
    const waitingBusy = companionMenuItems({
      status: {
        running: true,
        present: true,
        url: 'http://127.0.0.1:5000',
        connected: false,
        peers: [],
        policy: normalizeCompanionPolicy({ enabled: true, route: 'pc' }),
        pairing: null,
        devices: [],
        inboxCount: 0,
      },
      busy: true,
      onAction,
    });
    const subWait = /** @type {any[]} */ (waitingBusy[0].submenu);
    expect(subWait[0].label).toContain('waiting for phone');
    expect(subWait.find((i) => i.label === 'Stop Companion').enabled).toBe(false);

    expect(actions).toEqual([
      { kind: 'start', serve: false },
      { kind: 'start', serve: true },
      { kind: 'route', route: 'pc' },
      { kind: 'stop' },
      { kind: 'pair' },
      { kind: 'approve', claimId: 'cl-1' },
      { kind: 'captions', enabled: false },
      { kind: 'revoke', id: 'dev-1', name: 'Pixel 8a' },
      { kind: 'refresh' },
    ]);
  });

  test('builds shared-session checkboxes without replacing concurrent shares', async () => {
    const status = {
      ...emptyCompanionStatus(),
      running: true,
      candidates: [
        { key: 'codex:1', label: 'R&D · codex' },
        { key: 'agy:2', label: 'repo · agy' },
      ],
      policy: normalizeCompanionPolicy({ enabled: true, sharedSessions: ['agy:2', 'dsh:old'] }),
    };
    const onAction = vi.fn(),
      runCli = vi.fn(async () => 0);
    const menu = (busy = false) =>
      /** @type {any[]} */ (companionMenuItems({ status, busy, onAction })[0].submenu).find(
        (i) => i.label === 'Shared sessions'
      );
    expect(menu(true).enabled).toBe(false);
    const rows = /** @type {any[]} */ (menu().submenu).filter((i) => i.type === 'checkbox');
    expect(rows.map((i) => i.checked)).toEqual([false, false, true, true]);
    expect(rows[1].label).toContain('R&&D');
    for (const row of rows) row.click();
    for (const [action] of onAction.mock.calls) await runCompanionTrayAction(action, { runCli });
    expect(runCli.mock.calls.map((/** @type {any} */ m) => m[0])).toEqual([
      ['auto-share', 'on'],
      ['session', 'on', 'codex:1'],
      ['session', 'off', 'agy:2'],
      ['session', 'off', 'dsh:old'],
    ]);
  });

  test('offers explicit replies for the chosen shared target and a separate stop action', async () => {
    const status = {
      ...emptyCompanionStatus(),
      running: true,
      connected: true,
      peers: [{ id: 'dev-1', name: 'Pixel', replies: { sessionId: 's1', expiresAt: 300_000 } }],
      replyTargets: [{ key: 'codex:123', label: 'A', sessionId: 's1' }],
    };
    const onAction = vi.fn();
    const menu = /** @type {any} */ (
      companionMenuItems({ status, busy: false, onAction })[0].submenu
    );
    const grant = menu.find((/** @type {any} */ x) => x.label === 'Codex CLI replies');
    grant.submenu[0].click();
    expect(onAction).toHaveBeenLastCalledWith({
      kind: 'allow-replies',
      deviceId: 'dev-1',
      name: 'Pixel',
      key: 'codex:123',
      label: 'A',
    });
    menu.find((/** @type {any} */ x) => x.label?.includes('Disable replies')).click();
    const runCli = vi.fn(async () => 0);
    for (const [action] of onAction.mock.calls) await runCompanionTrayAction(action, { runCli });
    expect(runCli).toHaveBeenNthCalledWith(
      1,
      ['replies', 'allow', 'dev-1', 'codex:123'],
      expect.anything()
    );
    expect(runCli).toHaveBeenNthCalledWith(2, ['replies', 'off'], expect.anything());
    const desktop = menu.find((/** @type {any} */ x) => x.label === 'Codex Desktop replies');
    desktop.submenu[0].click();
    const pick = onAction.mock.calls.at(-1)?.[0];
    expect(pick).toMatchObject({
      kind: 'allow-desktop-replies',
      deviceId: 'dev-1',
      key: 'codex:123',
    });
    await runCompanionTrayAction(pick, { runCli });
    expect(runCli).toHaveBeenLastCalledWith(
      ['replies', 'allow-desktop', 'dev-1', 'codex:123'],
      expect.anything()
    );
  });

  test('runCompanionTrayAction executes pair, approve, route, captions, revoke, stop, and start cleanly', async () => {
    const dir = fresh('tray-act-');
    const env = { ...process.env, ECHAN_HOME: dir };
    const token = ensureAuthToken(dir);
    let exited = false;
    const bridge = await startCompanionBridge({
      policyFile: companionPath({ env }),
      devicesFile: companionDevicesPath({ env }),
      ipcSocketPath: companionSocketPath({ env, token }),
      ipcToken: token,
      secureCookie: false,
      log: vi.fn(),
      onExit: () => {
        exited = true;
      },
    });
    closers.push(bridge.close);

    // Pair returns parsed URL + code + confirmCode
    const paired = await runCompanionTrayAction({ kind: 'pair' }, { env });
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;
    expect(paired.pairing?.url).toContain(`${bridge.url}/#pair=`);
    expect(paired.pairing?.code).toMatch(/^[0-9a-f]{32}$/);
    expect(paired.pairing?.confirmCode).toMatch(/^\d{3}-\d{3}$/);

    // Device claims pairing -> tray approves it -> tray revokes it
    const claim = await (
      await fetch(`${bridge.url}/api/pair/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: bridge.url },
        body: JSON.stringify({ code: paired.pairing?.code, deviceName: 'Pixel 8a' }),
      })
    ).json();
    expect(
      (await runCompanionTrayAction({ kind: 'approve', claimId: claim.claimId }, { env })).ok
    ).toBe(true);
    const devId = bridge.listDevices()[0].id;

    expect((await runCompanionTrayAction({ kind: 'captions', enabled: false }, { env })).ok).toBe(
      true
    );
    expect(bridge.getPolicy().captions).toBe(false);
    expect((await runCompanionTrayAction({ kind: 'captions', enabled: true }, { env })).ok).toBe(
      true
    );
    expect(bridge.getPolicy().captions).toBe(true);
    expect((await runCompanionTrayAction({ kind: 'route', route: 'hold' }, { env })).ok).toBe(true);
    expect((await runCompanionTrayAction({ kind: 'route', route: 'pc' }, { env })).ok).toBe(true);
    expect((await runCompanionTrayAction({ kind: 'revoke', id: devId }, { env })).ok).toBe(true);
    expect((await runCompanionTrayAction({ kind: 'refresh' }, { env })).ok).toBe(true);

    // Failed action (with and without stderr), approve without claimId, and pair without URL
    const bad = await runCompanionTrayAction({ kind: 'revoke', id: 'missing-id' }, { env });
    expect(bad.ok).toBe(false);
    const silentFail = await runCompanionTrayAction(
      { kind: 'approve' },
      { env, runCli: /** @type {any} */ (vi.fn(async () => 1)) }
    );
    expect(silentFail).toEqual({ ok: false, error: 'companion approve failed (1)' });
    const barePair = await runCompanionTrayAction(
      { kind: 'pair' },
      { env, runCli: /** @type {any} */ (vi.fn(async () => 0)) }
    );
    expect(barePair).toEqual({
      ok: true,
      message: '',
      pairing: { url: null, code: '', confirmCode: '' },
    });

    // Start delegates to runner with --serve flag and ELECTRON_RUN_AS_NODE=1 (r1-4).
    const fakeRun = vi.fn(async (argv, deps) => {
      expect(argv).toEqual(['start', '--serve', '--https-port', '8444']);
      expect(deps?.env?.ELECTRON_RUN_AS_NODE).toBe('1');
      return 0;
    });
    expect(
      (
        await runCompanionTrayAction(
          { kind: 'start', serve: true },
          { env, runCli: /** @type {any} */ (fakeRun) }
        )
      ).ok
    ).toBe(true);

    const fakeRunLocal = vi.fn(async (argv, deps) => {
      expect(argv).toEqual(['start']);
      expect(deps?.env?.ELECTRON_RUN_AS_NODE).toBe('1');
      return 0;
    });
    expect(
      (
        await runCompanionTrayAction(
          { kind: 'start', serve: false },
          { env, runCli: /** @type {any} */ (fakeRunLocal) }
        )
      ).ok
    ).toBe(true);

    // Direct CLI start also sets ELECTRON_RUN_AS_NODE=1 when spawning the bridge child process (r1-4).
    const { runCompanion } = await import('../../cli/companion.js');
    const spawnSpy = vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }));
    const startRes = await runCompanion(['start'], {
      out: vi.fn(),
      err: vi.fn(),
      env,
      spawn: /** @type {any} */ (spawnSpy),
      request: /** @type {any} */ (
        vi.fn(async () => ({
          status: 200,
          json: {
            ok: true,
            url: 'http://127.0.0.1:5000',
            localPort: 5000,
            policy: { route: 'pc' },
          },
        }))
      ),
    });
    expect(startRes).toBe(0);
    expect(spawnSpy).toHaveBeenCalledWith(
      process.execPath,
      expect.any(Array),
      expect.objectContaining({ env: expect.objectContaining({ ELECTRON_RUN_AS_NODE: '1' }) })
    );

    expect((await runCompanionTrayAction({ kind: 'stop' }, { env })).ok).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(exited).toBe(true);
  });
});

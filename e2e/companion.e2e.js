import { expect, test } from '@playwright/test';
import { startCompanionBridge } from '../companion/bridge/bridge.js';
import { createCompanionIpcClient } from '../companion/bridge/ipc.js';
import {
  companionDevicesPath,
  companionPath,
  companionSocketPath,
  ensureAuthToken,
} from '../src/shared/paths.js';
import { fresh } from '../test/support.js';
import { launch } from './helpers.js';

/** Generates a 1.5s mono 24 kHz sine wave PCM buffer. */
function tonePcm(seconds = 1.5, rate = 24000) {
  const samples = Math.round(seconds * rate);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(7000 * Math.sin(i * 0.08)), i * 2);
  }
  return buf;
}

test('Companion Web/PWA pairs, streams PCM with safe captions, rotates, replays inbox, and handles revocation (T06/T07/T09/T10)', async ({
  page,
}) => {
  const dir = fresh('e2e-comp-');
  const env = { ...process.env, ECHAN_HOME: dir };
  const token = ensureAuthToken(dir);
  const bridge = await startCompanionBridge({
    policyFile: companionPath({ env }),
    devicesFile: companionDevicesPath({ env }),
    ipcSocketPath: companionSocketPath({ env, token }),
    ipcToken: token,
    secureCookie: false,
    log: () => {},
  });

  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const pairing = bridge.startPairing({ hostLabel: 'e2e-pc' });
    // 1. Unauthenticated browser opened via QR fragment (#pair=<code>) auto-fills code and strips fragment from URL.
    await page.goto(`${bridge.url}/#pair=${pairing.code}`);
    await expect(page.locator('#pairing')).toBeVisible();
    await expect(page.locator('#pair-code')).toHaveValue(pairing.code);
    expect(await page.evaluate(() => location.hash)).toBe('');
    await page.locator('#device-name').fill('Pixel 8a E2E');
    await page.locator('#pair-submit').click();
    await expect(page.locator('#confirm-code')).toHaveText(pairing.confirmCode);

    // PC approves the pending claim via IPC admin endpoint (matches real PC CLI flow).
    expect(bridge.listDevices()).toHaveLength(0);
    const { request } = await import('../src/shared/client.js');
    const approveRes = await request({
      socketPath: companionSocketPath({ env, token }),
      method: 'POST',
      path: '/v1/admin/approve',
      json: {},
      token,
    });
    expect(approveRes.status).toBe(200);
    const deviceId = approveRes.json.device.id;

    await expect(page.locator('#companion')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('#host-status')).toHaveText('接続中', { timeout: 5000 });

    // 2. Switch to Phone route and stream a live speech reply with an XSS-like string and unknown cue (T10 / s12).
    const moved = bridge.setRoute('phone');
    expect(moved.ok).toBe(true);
    await expect(page.locator('#route-pill')).toHaveText('PHONE');

    const ipc = createCompanionIpcClient({
      socketPath: companionSocketPath({ env, token }),
      token,
      initialPolicy: moved.policy,
      log: () => {},
    });
    const sink = ipc.makeRemoteSink({
      sessionId: 's1',
      routeGen: moved.policy.routeGen,
      captions: true,
      onDrop: () => {},
    });
    const xssLine = '<img src=x onerror=alert(1)>テスト完了だよ';
    sink.line?.(`[優しく]${xssLine}`, 'unknown_future_cue');
    sink.play(tonePcm(1.2), 24000);
    await sink.finish();

    // Unlock audio if suspended, verify clean tag-stripped caption, and test Pause -> Resume -> Stop (T07 / s12 / s14).
    if (await page.locator('#unlock-btn').isVisible()) {
      await page.locator('#unlock-btn').click();
    }
    await expect(page.locator('#caption')).toContainText('テスト完了だよ', { timeout: 5000 });
    await expect(page.locator('#caption')).not.toContainText('[優しく]');
    expect(await page.locator('#caption img').count()).toBe(0);

    await expect(page.locator('#pause-btn')).toBeEnabled();
    await page.locator('#pause-btn').click();
    await expect(page.locator('#pause-btn')).toHaveText('再開');
    await page.locator('#stop-btn').click();
    await expect(page.locator('#pause-btn')).toBeDisabled();
    await expect(page.locator('#stage')).toHaveAttribute('data-open', '0.000');

    // A subsequent live stream after Pause + Stop must NOT stall on suspended AudioContext (s14).
    const sink2 = ipc.makeRemoteSink({
      sessionId: 's1',
      routeGen: moved.policy.routeGen,
      captions: true,
      onDrop: () => {},
    });
    sink2.line?.('[明るく]2本目もすぐ再生できるよ');
    sink2.play(tonePcm(0.8), 24000);
    await sink2.finish();
    await expect(page.locator('#caption')).toContainText('2本目もすぐ再生できるよ', {
      timeout: 5000,
    });
    await expect(page.locator('#unlock-btn')).toBeHidden();

    // Rotation check (T07).
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(page.locator('#inbox-btn')).toBeInViewport();
    await page.setViewportSize({ width: 390, height: 844 });

    // 3. Open Inbox drawer and verify the item is listed safely with zero injected <img> elements (T09/T10).
    await page.locator('#inbox-btn').click();
    await expect(page.locator('#drawer')).toBeVisible();
    await expect(page.locator('#inbox-list')).toContainText('テスト完了だよ');
    expect(await page.locator('#drawer img').count()).toBe(0);
    await page.locator('#inbox-list button').first().click();
    await expect(page.locator('#drawer')).toBeHidden();

    // 4. Revoke device from PC -> browser immediately returns to pairing gate with form re-enabled for same-tab re-pair (T06 / s13).
    expect(bridge.revokeDevice(deviceId)).toBe(true);
    await expect(page.locator('#pairing')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('#pair-msg')).toContainText('解除');
    await expect(page.locator('#pair-submit')).toBeEnabled();
    await expect(page.locator('#pair-confirm')).toBeHidden();
  } finally {
    await bridge.close();
  }
});

test('Web clears withdrawn and pending captions, stops unshared audio and acknowledges only completed playback', async ({
  page,
}) => {
  const dir = fresh('web-policy-');
  const env = { ...process.env, ECHAN_HOME: dir };
  const token = ensureAuthToken(dir);
  const socketPath = companionSocketPath({ env, token });
  const bridge = await startCompanionBridge({
    policyFile: companionPath({ env }),
    devicesFile: companionDevicesPath({ env }),
    ipcSocketPath: socketPath,
    ipcToken: token,
    secureCookie: false,
    paceMs: 1,
    log: () => {},
  });
  try {
    const key = 'codex:web';
    bridge.updatePolicy({ sharedSessions: [key], selectedSession: key, captions: true });
    const pair = bridge.startPairing({ hostLabel: 'PC' });
    await page.goto(bridge.url + '/#pair=' + pair.code);
    await page.locator('#pair-submit').click();
    await expect(page.locator('#confirm-code')).toHaveText(pair.confirmCode);
    const { request } = await import('../src/shared/client.js');
    await request({ socketPath, token, path: '/v1/admin/approve', method: 'POST', json: {} });
    await expect(page.locator('#conn-dot')).toHaveAttribute('data-state', 'online');
    const policy = bridge.setRoute('phone').policy;
    const ipc = createCompanionIpcClient({
      socketPath,
      token,
      initialPolicy: policy,
      log: () => {},
    });
    const data = { sessionId: 's1', sessionKey: key, routeGen: policy.routeGen };
    await ipc.sendState({ ...data, kind: 'stop', at: 1, label: 'sample', harness: 'codex' });
    const pause = page.locator('#pause-btn');
    const caption = page.locator('#caption');
    async function buffer() {
      const stream = ipc.makeRemoteSink({ ...data, captions: true, onDrop: () => {} });
      stream.line?.('initial');
      stream.play(Buffer.alloc(48000), 24000);
      stream.line?.('future');
      stream.play(Buffer.alloc(24000), 24000);
      await stream.finish();
      if (await page.locator('#unlock-btn').isVisible()) await page.locator('#unlock-btn').click();
      await expect(caption).toHaveText('initial');
      await pause.click();
      await expect(pause).toHaveText('再開');
      await expect(page.locator('#unread-badge')).toHaveText('1');
    }
    await buffer();
    bridge.updatePolicy({ captions: false });
    await expect(page.locator('#captions-btn')).toHaveText('字幕 OFF');
    await expect(caption).not.toHaveText('initial');
    bridge.updatePolicy({ captions: true });
    await expect(page.locator('#captions-btn')).toHaveText('字幕 ON');
    await pause.click();
    await expect(pause).toBeDisabled();
    await expect(caption).not.toHaveText('future');
    await expect(page.locator('#unread-badge')).toHaveText('0');
    expect(bridge.listInbox()[0].played).toBe(true);
    await buffer();
    await ipc.sendState({ ...data, kind: 'approval', at: 2, label: 'sample', harness: 'codex' });
    await expect(page.locator('#state-text')).toHaveText('許可確認が発生');
    // Keep resume pending while the policy snapshot removes the playing session.
    await page.evaluate(() => {
      const original = AudioContext.prototype.resume;
      AudioContext.prototype.resume = function () {
        AudioContext.prototype.resume = original;
        return new Promise((resolve) => {
          Reflect.set(window, 'finishResume', () => resolve(undefined));
        });
      };
      const button = document.getElementById('pause-btn');
      Reflect.set(window, 'resumed', button?.onclick?.(new PointerEvent('click')));
    });
    bridge.updatePolicy({ sharedSessions: [] });
    await expect(page.locator('#unread-badge')).toHaveText('0');
    await expect(pause).toBeDisabled();
    await expect(caption).not.toHaveText('initial');
    await page.evaluate(async () => {
      Reflect.get(window, 'finishResume')();
      await Reflect.get(window, 'resumed');
    });
    await expect(page.locator('#state-text')).not.toHaveText('許可確認が発生');
  } finally {
    await bridge.close();
  }
});

test('Electron tray Companion submenu reflects status, toggles captions, pairs, and stops bridge', async () => {
  const ctx = await launch();
  /** @type {Awaited<ReturnType<typeof startCompanionBridge>> | null} */
  let bridge = null;
  let exitCalled = false;
  try {
    const readTray = () =>
      ctx.app.evaluate(() => {
        const items = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
        const comp = items.find((i) => i.label === 'Companion');
        return (comp?.submenu ?? []).map((/** @type {any} */ s) => ({
          label: s.label,
          type: s.type,
          checked: s.checked,
          enabled: s.enabled,
        }));
      });

    // Stopped by default with zero Companion overhead.
    const initial = await readTray();
    expect(initial[0]?.label).toContain('Stopped');

    // Start a live bridge in the same ECHAN_HOME and click Refresh status from the Electron tray.
    const env = { ...process.env, ECHAN_HOME: ctx.home };
    const token = ctx.token ?? ensureAuthToken(ctx.home);
    bridge = await startCompanionBridge({
      policyFile: companionPath({ env }),
      devicesFile: companionDevicesPath({ env }),
      ipcSocketPath: companionSocketPath({ env, token }),
      ipcToken: token,
      secureCookie: false,
      log: () => {},
      onExit: () => {
        exitCalled = true;
      },
    });

    await ctx.app.evaluate(() => {
      const items = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
      const comp = items.find((i) => i.label === 'Companion');
      comp.submenu.find((/** @type {any} */ s) => s.label === 'Refresh status').click();
    });
    await expect
      .poll(async () => (await readTray())[0]?.label ?? '')
      .toContain('Running (waiting for phone)');

    // The startup poll can publish the running label while the refresh action
    // still disables clicks. Exercise only an enabled item, as in the real tray.
    await expect
      .poll(async () => {
        const item = (await readTray()).find((/** @type {any} */ s) => s.label === 'Send captions');
        return item?.enabled === true && item.checked === true;
      })
      .toBe(true);
    // Use the live tray, including its poller, to discover and opt out of a new session.
    const shareRow = (/** @type {string} */ label, click = false) =>
      ctx.app.evaluate(
        (_electron, [name, activate]) => {
          const items = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
          const menu = items
            .find((i) => i.label === 'Companion')
            .submenu.find((/** @type {any} */ i) => i.label === 'Shared sessions');
          const item = menu.submenu.find((/** @type {any} */ i) => i.label === name);
          if (!menu.enabled || !item) return null;
          if (activate) item.click();
          return item.checked;
        },
        [label, click]
      );
    const auto = 'Auto-share new sessions';
    expect(await shareRow(auto, true)).toBe(false);
    await expect.poll(() => shareRow(auto)).toBe(true);
    const client = createCompanionIpcClient({
      socketPath: companionSocketPath({ env, token }),
      token,
      initialPolicy: bridge.getPolicy(),
      log: () => {},
    });
    const discovered = { key: 'codex:fixture1', label: 'Work · codex' };
    await client.refreshPolicy(discovered);
    const row = 'Work · codex · fixture1';
    await expect.poll(() => shareRow(row)).toBe(true);
    expect(await shareRow(row, true)).toBe(true);
    await expect.poll(() => shareRow(row)).toBe(false);
    await client.refreshPolicy(discovered);
    expect(client.getPolicy().sharedSessions).toEqual([]);
    expect(await shareRow(auto, true)).toBe(true);
    await expect.poll(() => shareRow(auto)).toBe(false);

    // Toggle Send captions off via the Electron tray checkbox and wait for menu rebuild to finish.
    await ctx.app.evaluate(() => {
      const items = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
      const comp = items.find((i) => i.label === 'Companion');
      comp.submenu.find((/** @type {any} */ s) => s.label === 'Send captions').click();
    });
    await expect.poll(() => bridge?.getPolicy().captions).toBe(false);
    await expect
      .poll(async () => {
        const cap = (await readTray()).find((/** @type {any} */ s) => s.label === 'Send captions');
        return Boolean(cap && cap.checked === false && cap.enabled === true);
      })
      .toBe(true);

    // Click Pair new device… and verify the bridge now has an active pending pairing window.
    await ctx.app.evaluate(() => {
      const items = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
      const comp = items.find((i) => i.label === 'Companion');
      comp.submenu.find((/** @type {any} */ s) => s.label === 'Pair new device…').click();
    });
    const { request } = await import('../src/shared/client.js');
    await expect
      .poll(async () => {
        const st = await request({
          socketPath: companionSocketPath({ env, token }),
          method: 'POST',
          path: '/v1/admin/status',
          json: {},
          token,
        });
        return st.json?.pairing?.confirmCode ?? '';
      })
      .toMatch(/^\d{3}-\d{3}$/);

    // When a phone claims pairing in-memory, the tray poller surfaces Approve automatically (s4).
    const p2 = bridge.startPairing({ hostLabel: 'e2e-pc' });
    const claimRes = await fetch(`${bridge.url}/api/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: bridge.url },
      body: JSON.stringify({ code: p2.code, deviceName: 'TrayPhone' }),
    });
    expect(claimRes.status).toBe(200);
    await expect
      .poll(async () =>
        (await readTray()).some((/** @type {any} */ s) => s.label?.includes('Approve "TrayPhone"'))
      )
      .toBe(true);
    await expect
      .poll(async () => {
        const stopItem = (await readTray()).find(
          (/** @type {any} */ s) => s.label === 'Stop Companion'
        );
        return stopItem?.enabled === true;
      })
      .toBe(true);

    // Click Stop Companion from the tray and verify bridge onExit fires cleanly.
    await ctx.app.evaluate(() => {
      const items = /** @type {any[]} */ (/** @type {any} */ (globalThis).__echanTray());
      const comp = items.find((i) => i.label === 'Companion');
      comp.submenu.find((/** @type {any} */ s) => s.label === 'Stop Companion').click();
    });
    await expect.poll(() => exitCalled).toBe(true);
  } finally {
    await bridge?.close();
    await ctx.app.close();
  }
});

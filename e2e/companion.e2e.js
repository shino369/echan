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

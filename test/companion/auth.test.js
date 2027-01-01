import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  clearCookieHeader,
  createAuthStore,
  extractTokenFromRequest,
  isAllowedOrigin,
  PAIRING_TTL_MS,
  sessionCookieHeader,
} from '../../companion/bridge/auth.js';
import { fresh } from '../support.js';

describe('companion pairing auth and revocation (2b)', () => {
  test('completes 90s one-time pairing, hashes token at rest, rejects reuse, and supports instant revoke (T06)', () => {
    let clock = 100_000;
    const file = path.join(fresh('auth-'), 'companion-devices.json');
    const auth = createAuthStore(file, { now: () => clock });

    const pairing = auth.startPairing({ hostLabel: 'desktop-fixture' });
    expect(pairing.code).toMatch(/^[0-9a-f]{32,}$/);
    expect(pairing.confirmCode).toMatch(/^\d{3}-\d{3}$/);

    // Wrong code fails without consuming pairing.
    expect(auth.claimPairing({ code: '0'.repeat(32), deviceName: 'Pixel 8a' }).ok).toBe(false);

    // Correct code succeeds and produces a pending claim awaiting PC approval.
    const claimed = auth.claimPairing({ code: pairing.code, deviceName: 'Pixel 8a' });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    expect(claimed.confirmCode).toBe(pairing.confirmCode);

    // Concurrent/duplicate claim of the same one-time code is rejected.
    expect(auth.claimPairing({ code: pairing.code, deviceName: 'Other' }).ok).toBe(false);

    // PC approves -> issues token once; disk stores only SHA-256 hash, never plaintext token.
    const approved = auth.approvePairing(claimed.claimId);
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;
    const token = approved.token;
    expect(auth.takeApprovedToken(claimed.claimId)).toBe(token);
    // Second read of approved token is burned (one-time).
    expect(auth.takeApprovedToken(claimed.claimId)).toBeNull();
    // Approving again is rejected.
    expect(auth.approvePairing(claimed.claimId).ok).toBe(false);

    const disk = fs.readFileSync(file, 'utf8');
    expect(disk).not.toContain(token);
    expect(auth.verifyToken(token)).toMatchObject({ id: approved.device.id, name: 'Pixel 8a' });

    // Session preferences survive a bridge restart without joining public device records.
    expect(auth.saveMuted(approved.device.id, new Set(['agy:private']))).toBe(true);
    expect(createAuthStore(file).muted(approved.device.id)).toEqual(new Set(['agy:private']));
    expect(auth.saveNames(approved.device.id, new Map([['agy:private', 'Travel']]))).toBe(true);
    expect(createAuthStore(file).names(approved.device.id).get('agy:private')).toBe('Travel');
    expect(JSON.stringify(auth.listDevices())).not.toContain('private');
    // Revoking immediately rejects the old token.
    expect(auth.revokeDevice(approved.device.id)).toBe(true);
    expect(auth.verifyToken(token)).toBeNull();
    expect(auth.muted(approved.device.id).size).toBe(0);
    expect(auth.names(approved.device.id).size).toBe(0);
    expect(auth.saveNames(approved.device.id, new Map())).toBe(false);
    expect(auth.saveMuted(approved.device.id, new Set())).toBe(false);
    expect(auth.listDevices()[0].revokedAt).toBe(clock);
  });

  test('rejects expired pairing codes and locks out after consecutive failures', () => {
    let clock = 500_000;
    const file = path.join(fresh('auth-exp-'), 'companion-devices.json');
    const auth = createAuthStore(file, { now: () => clock });

    const p1 = auth.startPairing({ hostLabel: 'desktop-fixture' });
    clock += PAIRING_TTL_MS + 1;
    expect(auth.claimPairing({ code: p1.code, deviceName: 'Pixel 8a' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/expired/),
    });

    const p2 = auth.startPairing({ hostLabel: 'desktop-fixture' });
    for (let i = 0; i < 5; i++) {
      expect(auth.claimPairing({ code: 'f'.repeat(32), deviceName: 'Bad' }).ok).toBe(false);
    }
    // Even the real code is rejected once failure limit is hit.
    expect(auth.claimPairing({ code: p2.code, deviceName: 'Pixel 8a' }).ok).toBe(false);

    // No active pairing, unknown claimId, expired approval, and blank deviceName handling
    const auth2 = createAuthStore(path.join(fresh('auth-edge-'), 'devices.json'), {
      now: () => clock,
    });
    expect(auth2.pendingPairing()).toBeNull();
    expect(auth2.claimPairing({ code: 'abc', deviceName: '' }).ok).toBe(false);
    expect(auth2.approvePairing('none').ok).toBe(false);
    const p3 = auth2.startPairing({ hostLabel: '' });
    expect(auth2.pendingPairing()?.confirmCode).toBe(p3.confirmCode);
    const c3 = auth2.claimPairing({ code: p3.code, deviceName: '   ' });
    expect(c3.ok).toBe(true);
    if (c3.ok) {
      expect(auth2.pendingPairing()?.claim?.deviceName).toBe('Unknown device');
      expect(auth2.approvePairing('wrong-id').ok).toBe(false);
      clock += PAIRING_TTL_MS + 1;
      expect(auth2.approvePairing(c3.claimId).ok).toBe(false);
    }

    // Valid claim near the end of the 90s window extends PC approval grace to at least 60s.
    const p4 = auth2.startPairing({ hostLabel: 'pc' });
    clock += PAIRING_TTL_MS - 5_000;
    const c4 = auth2.claimPairing({ code: p4.code, deviceName: 'Pixel 8a' });
    expect(c4.ok).toBe(true);
    if (c4.ok) {
      clock += 30_000; // past original 90s, still within 60s post-claim approval grace
      expect(auth2.hasPendingClaim(c4.claimId)).toBe(true);
      expect(auth2.approvePairing(c4.claimId).ok).toBe(true);
    }
  });

  test('extracts tokens from Bearer header or HttpOnly cookie only (never query) and validates Origin', () => {
    expect(
      extractTokenFromRequest({
        headers: { authorization: 'Bearer abc123' },
        url: '/?token=evil',
      })
    ).toBe('abc123');
    expect(
      extractTokenFromRequest({
        headers: { cookie: 'foo=1; echan_companion=tok999; bar=2' },
        url: '/',
      })
    ).toBe('tok999');
    expect(extractTokenFromRequest({ headers: {}, url: '/?token=query-not-allowed' })).toBeNull();
    expect(
      extractTokenFromRequest({ headers: { cookie: 'badpart; echan_companion=' }, url: '/' })
    ).toBeNull();
    expect(
      extractTokenFromRequest({ headers: { authorization: 'Bearer   ' }, url: '/' })
    ).toBeNull();

    expect(sessionCookieHeader('tok')).toContain('HttpOnly; SameSite=Strict; Secure');
    expect(sessionCookieHeader('tok', { secure: false })).not.toContain('Secure');
    expect(clearCookieHeader()).toContain('Max-Age=0; HttpOnly; SameSite=Strict; Secure');
    expect(clearCookieHeader({ secure: false })).not.toContain('Secure');

    expect(isAllowedOrigin({ headers: {} }, 'https://host:8444')).toBe(true);
    // verifyToken rejects non-strings, short strings, and unknown valid-length tokens
    const auth = createAuthStore(path.join(fresh('auth-ver-'), 'devices.json'));
    expect(auth.verifyToken(null)).toBeNull();
    expect(auth.verifyToken('short')).toBeNull();
    expect(auth.verifyToken('a'.repeat(64))).toBeNull();
    expect(auth.takeApprovedToken('missing')).toBeNull();
    expect(auth.startPairing().code).toMatch(/^[0-9a-f]{32}$/);
    expect(auth.claimPairing({ code: 123, deviceName: null }).ok).toBe(false);

    expect(
      isAllowedOrigin({ headers: { origin: 'https://host:8444' } }, 'https://host:8444', {
        requireOrigin: true,
      })
    ).toBe(true);
    expect(
      isAllowedOrigin({ headers: { origin: 'https://evil.example' } }, 'https://host:8444', {
        requireOrigin: true,
      })
    ).toBe(false);
    expect(isAllowedOrigin({ headers: {} }, 'https://host:8444', { requireOrigin: true })).toBe(
      false
    );
    expect(isAllowedOrigin({ headers: {} }, 'https://host:8444', { requireOrigin: false })).toBe(
      true
    );
  });
});

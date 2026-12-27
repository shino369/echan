// Companion pairing (90s one-time code + PC confirmation), revocable device tokens (SHA-256
// hashed at rest), HttpOnly session cookies, and strict Origin validation.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { withConfigLock } from '../../src/shared/config.js';
import { loadJson, saveJson } from '../../src/shared/store.js';

export const PAIRING_TTL_MS = 90_000;
export const MAX_PAIR_FAILURES = 5;
export const COOKIE_NAME = 'echan_companion';

/**
 * @typedef {{ id: string, name: string, tokenHash: string, mutedSessions?: string[], sessionNames?: Array<[string,string]>, createdAt: number, revokedAt: number | null }} StoredDevice
 * @typedef {{ id: string, name: string, createdAt: number, revokedAt: number | null }} PublicDevice
 * @typedef {{
 *   code: string,
 *   confirmCode: string,
 *   hostLabel: string,
 *   expiresAt: number,
 *   failures: number,
 *   consumed: boolean,
 *   claim: null | { claimId: string, deviceName: string, at: number, approvedToken: string | null, tokenTaken: boolean },
 * }} ActivePairing
 */

/** @param {string} token */
function hashToken(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** @param {string} a @param {string} b */
function safeEqual(a, b) {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** @param {unknown} raw */
function cleanName(raw) {
  if (typeof raw !== 'string') return 'Unknown device';
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 48);
  return cleaned || 'Unknown device';
}

/** @param {string} file @returns {StoredDevice[]} */
function readDevices(file) {
  const data = loadJson(file, null);
  if (!data || typeof data !== 'object' || !Array.isArray(data.devices)) return [];
  return data.devices.filter(
    (/** @type {any} */ d) =>
      d &&
      typeof d.id === 'string' &&
      typeof d.name === 'string' &&
      typeof d.tokenHash === 'string' &&
      typeof d.createdAt === 'number'
  );
}

/**
 * Manages one-time pairing sessions and persistent revocable device credentials.
 * Plaintext tokens are never written to disk; only SHA-256 digests are persisted.
 * @param {string} file
 * @param {{ now?: () => number }} [options]
 */
export function createAuthStore(file, { now = Date.now } = {}) {
  /** @type {ActivePairing | null} */
  let pairing = null;

  /** @param {StoredDevice[]} devices */
  function writeDevices(devices) {
    withConfigLock(file, () => {
      saveJson(file, { schema: 1, devices });
    });
  }

  return {
    /**
     * Starts a 90-second one-time pairing window (replaces any prior unfinished pairing).
     * @param {{ hostLabel?: string, ttlMs?: number }} [opts]
     */
    startPairing({ hostLabel = 'echan-host', ttlMs = PAIRING_TTL_MS } = {}) {
      const code = randomBytes(16).toString('hex');
      const a = String(randomInt(0, 1000)).padStart(3, '0');
      const b = String(randomInt(0, 1000)).padStart(3, '0');
      const confirmCode = `${a}-${b}`;
      const expiresAt = now() + ttlMs;
      pairing = {
        code,
        confirmCode,
        hostLabel: cleanName(hostLabel),
        expiresAt,
        failures: 0,
        consumed: false,
        claim: null,
      };
      return { code, confirmCode, expiresAt };
    },

    /** Returns sanitized active pairing status (for PC CLI inspection). */
    pendingPairing() {
      if (!pairing || pairing.consumed || now() >= pairing.expiresAt) return null;
      return {
        confirmCode: pairing.confirmCode,
        expiresAt: pairing.expiresAt,
        claim: pairing.claim
          ? { claimId: pairing.claim.claimId, deviceName: pairing.claim.deviceName }
          : null,
      };
    },

    /**
     * Device submits the one-time code to request pairing approval on PC.
     * @param {{ code: unknown, deviceName?: unknown }} req
     * @returns {{ ok: true, claimId: string, confirmCode: string } | { ok: false, error: string }}
     */
    claimPairing({ code, deviceName }) {
      if (!pairing || pairing.consumed) return { ok: false, error: 'no active pairing' };
      if (now() >= pairing.expiresAt) {
        pairing.consumed = true;
        return { ok: false, error: 'pairing expired' };
      }
      if (pairing.failures >= MAX_PAIR_FAILURES) {
        pairing.consumed = true;
        return { ok: false, error: 'too many failed attempts' };
      }
      if (pairing.claim) return { ok: false, error: 'pairing already claimed' };
      if (typeof code !== 'string' || !safeEqual(code, pairing.code)) {
        pairing.failures++;
        if (pairing.failures >= MAX_PAIR_FAILURES) pairing.consumed = true;
        return { ok: false, error: 'invalid pairing code' };
      }
      const claimId = randomBytes(12).toString('hex');
      // Give the PC operator at least 60s to verify confirmCode and approve after a valid claim.
      pairing.expiresAt = Math.max(pairing.expiresAt, now() + 60_000);
      pairing.claim = {
        claimId,
        deviceName: cleanName(deviceName),
        at: now(),
        approvedToken: null,
        tokenTaken: false,
      };
      return { ok: true, claimId, confirmCode: pairing.confirmCode };
    },

    /**
     * PC approves a pending claim after verifying deviceName and confirmCode.
     * Consumes the pairing permanently and persists the hashed device token.
     * @param {string} claimId
     * @returns {{ ok: true, device: PublicDevice, token: string } | { ok: false, error: string }}
     */
    approvePairing(claimId) {
      if (!pairing || pairing.consumed || !pairing.claim) {
        return { ok: false, error: 'no pending claim' };
      }
      if (now() >= pairing.expiresAt) {
        pairing.consumed = true;
        return { ok: false, error: 'pairing expired' };
      }
      if (typeof claimId !== 'string' || !safeEqual(claimId, pairing.claim.claimId)) {
        return { ok: false, error: 'unknown claimId' };
      }
      const token = randomBytes(32).toString('hex');
      const createdAt = now();
      /** @type {StoredDevice} */
      const stored = {
        id: `dev-${randomBytes(6).toString('hex')}`,
        name: pairing.claim.deviceName,
        tokenHash: hashToken(token),
        createdAt,
        revokedAt: null,
      };
      const devices = readDevices(file);
      devices.push(stored);
      writeDevices(devices);
      pairing.consumed = true;
      pairing.claim.approvedToken = token;
      return {
        ok: true,
        token,
        device: { id: stored.id, name: stored.name, createdAt, revokedAt: null },
      };
    },

    /**
     * Returns true while `claimId` still matches an active, unexpired pairing awaiting PC approval.
     * @param {string} claimId
     */
    hasPendingClaim(claimId) {
      if (!pairing || pairing.consumed || !pairing.claim || now() >= pairing.expiresAt) {
        return false;
      }
      return typeof claimId === 'string' && safeEqual(claimId, pairing.claim.claimId);
    },

    /**
     * One-time retrieval of the approved token by the claiming browser so it can receive its
     * HttpOnly session cookie. Burns the token from memory immediately on read.
     * @param {string} claimId
     * @returns {string | null}
     */
    takeApprovedToken(claimId) {
      if (!pairing?.claim || !pairing.claim.approvedToken || pairing.claim.tokenTaken) return null;
      if (typeof claimId !== 'string' || !safeEqual(claimId, pairing.claim.claimId)) return null;
      const tok = pairing.claim.approvedToken;
      pairing.claim.approvedToken = null;
      pairing.claim.tokenTaken = true;
      return tok;
    },

    /**
     * Verifies a device token in constant time against all active (non-revoked) devices.
     * @param {string | null | undefined} token
     * @returns {{ id: string, name: string } | null}
     */
    verifyToken(token) {
      if (typeof token !== 'string' || token.length < 32) return null;
      const digest = hashToken(token);
      for (const dev of readDevices(file)) {
        if (dev.revokedAt !== null) continue;
        if (safeEqual(digest, dev.tokenHash)) {
          return { id: dev.id, name: dev.name };
        }
      }
      return null;
    },

    /** Private listening preferences. Only the local bridge sees host keys.
     * @param {string} id @returns {Set<string>} */
    muted(id) {
      const keys = readDevices(file).find(
        (d) => d.id === id && d.revokedAt === null
      )?.mutedSessions;
      return new Set(Array.isArray(keys) ? keys.filter((k) => typeof k === 'string') : []);
    },

    /** @param {string} id @returns {Map<string,string>} */
    names(id) {
      const saved = readDevices(file).find(
        (d) => d.id === id && d.revokedAt === null
      )?.sessionNames;
      const names = new Map();
      if (Array.isArray(saved))
        for (const pair of saved) {
          if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string')
            names.set(pair[0], pair[1]);
        }
      return names;
    },

    /** @param {string} id @param {Map<string,string>} names */
    saveNames(id, names) {
      const devices = readDevices(file);
      const device = devices.find((d) => d.id === id && d.revokedAt === null);
      if (!device) return false;
      device.sessionNames = [...names];
      writeDevices(devices);
      return true;
    },

    /** @param {string} id @param {Set<string>} keys */
    saveMuted(id, keys) {
      const devices = readDevices(file);
      const device = devices.find((d) => d.id === id && d.revokedAt === null);
      if (!device) return false;
      device.mutedSessions = [...keys];
      writeDevices(devices);
      return true;
    },

    /**
     * Immediately revokes a paired device by ID.
     * @param {string} id
     * @returns {boolean}
     */
    revokeDevice(id) {
      const devices = readDevices(file);
      const target = devices.find((d) => d.id === id && d.revokedAt === null);
      if (!target) return false;
      target.revokedAt = now();
      delete target.mutedSessions;
      delete target.sessionNames;
      writeDevices(devices);
      return true;
    },

    /** @returns {PublicDevice[]} */
    listDevices() {
      return readDevices(file).map(({ id, name, createdAt, revokedAt }) => ({
        id,
        name,
        createdAt,
        revokedAt,
      }));
    },
  };
}

/**
 * Extracts a companion bearer token from Authorization header or HttpOnly cookie only.
 * URL query strings are intentionally ignored so tokens never leak into logs or referrers.
 * @param {{ headers?: Record<string, string | string[] | undefined>, url?: string }} req
 * @returns {string | null}
 */
export function extractTokenFromRequest(req) {
  const auth = req.headers?.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const val = auth.slice(7).trim();
    if (val) return val;
  }
  const cookie = req.headers?.cookie;
  if (typeof cookie === 'string') {
    for (const part of cookie.split(';')) {
      const idx = part.indexOf('=');
      if (idx < 0) continue;
      const k = part.slice(0, idx).trim();
      if (k === COOKIE_NAME) {
        const v = part.slice(idx + 1).trim();
        if (v) return v;
      }
    }
  }
  return null;
}

/** @param {string} token @param {{ secure?: boolean }} [opts] */
export function sessionCookieHeader(token, { secure = true } = {}) {
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
}

/** @param {{ secure?: boolean }} [opts] */
export function clearCookieHeader({ secure = true } = {}) {
  return `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
}

/**
 * Strict Origin validation for browser HTTP POST and WebSocket upgrade requests.
 * @param {{ headers?: Record<string, string | string[] | undefined> }} req
 * @param {string} expectedOrigin
 * @param {{ requireOrigin?: boolean }} [opts]
 * @returns {boolean}
 */
export function isAllowedOrigin(req, expectedOrigin, { requireOrigin = false } = {}) {
  const origin = req.headers?.origin;
  if (origin === undefined) return !requireOrigin;
  return origin === expectedOrigin;
}

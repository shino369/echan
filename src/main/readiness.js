// Renderer readiness for the avatar window: one promise per load, settled only by that load's
// avatar:ready (matched by the load id main put in its URL) or a main-frame did-fail-load.

/** @typedef {{ ok: boolean, error?: string }} ReadyInfo */

/**
 * @returns {{
 *   beginLoad: () => string, report: (info: unknown) => ReadyInfo | null,
 *   fail: (error: string) => void, waited: () => Promise<ReadyInfo>
 * }}
 */
export function createReadiness() {
  let seq = 0;
  let current = '';
  /** @type {(info: ReadyInfo) => void} */
  let settle = /** @type {any} */ (undefined);
  /** @type {Promise<ReadyInfo>} */
  let promise = new Promise((resolve) => (settle = resolve));
  return {
    /** Resets readiness and returns the new load id for the page URL. */
    beginLoad() {
      seq += 1;
      current = String(seq);
      promise = new Promise((resolve) => (settle = resolve));
      return current;
    },
    /** Settles the current load when [info] carries its load id; returns the result or null. */
    report(info) {
      if (!info || typeof info !== 'object') return null;
      const msg = /** @type {Record<string, unknown>} */ (info);
      if (String(msg.load ?? '') !== current) return null;
      const result = { ok: msg.ok === true, error: String(msg.error ?? '') };
      settle(result);
      return result;
    },
    /** Settles the current load as failed (e.g. did-fail-load). */
    fail(error) {
      settle({ ok: false, error });
    },
    /** Resolves with the current load's result. */
    waited() {
      return promise;
    },
  };
}

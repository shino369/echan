// Renderer readiness for the avatar window: one promise per load, settled only by that load's
// avatar:ready (matched by the load id main put in its URL), a main-frame did-fail-load, or a
// window/renderer failure. A new load settles any previous waiter as superseded.

/** @typedef {{ ok: boolean, error?: string }} ReadyInfo */

/**
 * @returns {{
 *   beginLoad: () => string, report: (info: unknown) => ReadyInfo | null,
 *   fail: (error: string, loadId?: string) => void, waited: () => Promise<ReadyInfo>
 * }}
 */
export function createReadiness() {
  let seq = 0;
  let current = '';
  let active = false;
  /** @type {(info: ReadyInfo) => void} */
  let settle = /** @type {any} */ (undefined);
  /** @type {Promise<ReadyInfo>} */
  let promise = new Promise((resolve) => (settle = resolve));
  /**
   * @param {ReadyInfo} info
   */
  const finish = (info) => {
    if (!active) return false;
    active = false;
    settle(info);
    return true;
  };
  return {
    /** Resets readiness and returns the new load id for the page URL. */
    beginLoad() {
      finish({ ok: false, error: 'superseded by a newer load' });
      seq += 1;
      current = String(seq);
      active = true;
      promise = new Promise((resolve) => (settle = resolve));
      return current;
    },
    /** Settles the current load when [info] carries its load id; returns the result or null. */
    report(info) {
      if (!info || typeof info !== 'object') return null;
      const msg = /** @type {Record<string, unknown>} */ (info);
      if (String(msg.load ?? '') !== current || !active) return null;
      const result = { ok: msg.ok === true, error: String(msg.error ?? '') };
      finish(result);
      return result;
    },
    /**
     * Settles the current load as failed (e.g. did-fail-load, renderer crash, window closed).
     * With [loadId] given, a failure for another load is ignored.
     */
    fail(error, loadId) {
      if (loadId !== undefined && String(loadId) !== current) return;
      finish({ ok: false, error });
    },
    /** Resolves with the current load's result. */
    waited() {
      return promise;
    },
  };
}

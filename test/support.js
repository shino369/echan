// Shared test helpers.
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** A new empty directory under the OS temp dir, with symlinks resolved (macOS /var). */
export const fresh = (prefix = 'echan-test-') =>
  realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));

/**
 * Collects the lines a CLI prints; extra joins the deps passed to main.
 * @param {Record<string, unknown>} [extra]
 */
export function captureIo(extra = {}) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const deps = /** @type {any} */ ({
    out: (/** @type {string} */ s) => out.push(s),
    err: (/** @type {string} */ s) => err.push(s),
    ...extra,
  });
  return { out, err, deps };
}

/** A small rig like E-chan's rig.json. Not in a test file: importing one re-runs its tests. */
export const RIG = {
  clips: ['modifier:m29:x', 'modifier:m31:x'],
  clipAliases: { Idle: 'modifier:m29:x', Nod: 'modifier:m31:x' },
  expressions: ['smile', 'smug'],
  hitAreas: ['HitAreaHead'],
  parameters: [
    { id: 'ParamAngleX', min: -30, max: 30, default: 0 },
    { id: 'ParamAngleZ', min: -15, max: 15, default: 0 },
    { id: 'ParamOutfit', min: 0, max: 2, default: 0 },
    { id: 'ParamArmPose', min: 0, max: 1, default: 0 },
    { id: 'ParamPaws', min: 0, max: 1, default: 0 },
  ],
};

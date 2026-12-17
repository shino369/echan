// Converts a standard Live2D Cubism package (model3.json + .moc3 + textures and optional
// motion3/exp3/physics3/pose3/userdata3/cdi3) into a PSD2Live P2LRT v2 rig. The output keeps
// Cubism's evaluation semantics (deformers, blend shapes, draw order, physics, clips, expressions).
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseMoc } from './moc3.js';
import { StrTable, Out, writeGrid, writeChannels, writeBindings, buildContainer } from './p2lrt.js';

const KEY_SNAP = 0.001;
const DEFAULT_DRAW_ORDER = 500;

/** The next float32 above [v] (or below, with [up] false). @param {number} v @param {boolean} up */
function adjacentF32(v, up) {
  if (!Number.isFinite(v)) return v;
  const dv = new DataView(new ArrayBuffer(4));
  dv.setFloat32(0, v, true);
  let bits = dv.getUint32(0, true);
  if (v === 0) bits = up ? 1 : 0x80000001;
  else bits = v > 0 === up ? bits + 1 : bits - 1;
  dv.setUint32(0, bits, true);
  return dv.getFloat32(0, true);
}

/**
 * Returns the float32 nearest [x + delta] in the delta direction, moved further one ULP at a time
 * until the float32 gap from [x] is at least float32(|delta|). Keeps guard keys strictly monotonic
 * and strictly outside the runtime's `< KEY_SNAP` snap comparison.
 * @param {number} x @param {number} delta @returns {number}
 */
function stepF32(x, delta) {
  const up = delta > 0;
  const target = Math.fround(Math.abs(delta));
  /** @param {number} v */
  const adjacent = (v) => adjacentF32(v, up);
  let y = Math.fround(x + delta);
  if (up ? y <= x : y >= x) y = adjacent(x);
  while (Number.isFinite(y) && Math.abs(Math.fround(y - x)) < target) y = adjacent(y);
  if (!Number.isFinite(y)) {
    throw new Error(`guard key for ${x} is out of range\nFix: check the model's parameter keys`);
  }
  return y;
}
const GENERATOR = 'echan-cubism-converter';
const GENERATOR_VERSION = '1.0.0';

/** Byte caps for referenced files; keeps a malformed package from exhausting memory. */
export const LIMITS = {
  json: 8 * 1024 * 1024,
  texture: 64 * 1024 * 1024,
  moc: 256 * 1024 * 1024,
};
/** Dense grid cell cap (stricter than the runtime's 2^24 `Keyform grid too large` limit). */
export const MAX_GRID_CELLS = 1 << 23;
/** Total gated-grid cells over the whole model (ancestor part bands can multiply a grid). */
export const MAX_MODEL_GRID_CELLS = 1 << 23;
/** Keyform geometry caps (warp points, mesh vertices): per object and for the whole model. */
export const MAX_KEYFORM_POINTS = 1 << 22;
export const MAX_MODEL_POINTS = 1 << 25;
/** Model-wide record caps for copied keyforms, blend-shape targets/constraints, masks and glue. */
export const MAX_MODEL_RECORDS = 1 << 22;
/** Model-wide triangle index cap (pool reuse across meshes copies indices). */
export const MAX_MODEL_TRIANGLES = 1 << 25;
/** Color table cap: base multiply/screen colors are copied into JS arrays. */
export const MAX_COLOR_ENTRIES = 1 << 20;
/** Model-wide gated-grid ancestor walk cap (parts × objects). */
export const MAX_MODEL_GATED_STEPS = 1 << 20;
/** Companion JSON caps: number of reads and cumulative bytes read for one model. */
export const MAX_COMPANION_FILES = 256;
export const MAX_COMPANION_BYTES = 64 * 1024 * 1024;
/** Texture page caps: entry count and total bytes of distinct page files kept in memory. */
export const MAX_TEXTURES = 64;
export const MAX_TEXTURE_BYTES = 192 * 1024 * 1024;

/**
 * A budget for the whole model's gated grid cells; throws a Fix-bearing error past [perObject]
 * for one grid or [total] overall.
 * @param {number} [perObject] @param {number} [total]
 * @returns {(cells: number, what: string) => void}
 */
export function gridCellBudget(perObject = MAX_GRID_CELLS, total = MAX_MODEL_GRID_CELLS) {
  let used = 0;
  return (cells, what) => {
    used += cells;
    if (cells > perObject || used > total) {
      throw new Error(
        `${what} keyform grid is too large (${cells} cells, ${used} total; limits ${perObject} per object, ${total} total)\nFix: use a smaller model`
      );
    }
  };
}

/**
 * A budget for copied model records (keyforms, targets, constraints, masks, glue pairs); throws a
 * Fix-bearing error past [limit].
 * @param {number} [limit]
 * @returns {(n: number, what: string) => void}
 */
export function recordBudget(limit = MAX_MODEL_RECORDS) {
  let used = 0;
  return (n, what) => {
    used += n;
    if (used > limit) {
      throw new Error(
        `${what} is too large for the model (${used} entries; limit ${limit})\nFix: use a smaller model`
      );
    }
  };
}

/**
 * A budget for optional companion JSON reads; throws a Fix-bearing error past [maxFiles] reads
 * or [maxBytes] cumulative bytes.
 * @param {number} [maxFiles] @param {number} [maxBytes]
 * @returns {(bytes: number) => void}
 */
export function companionJsonBudget(
  maxFiles = MAX_COMPANION_FILES,
  maxBytes = MAX_COMPANION_BYTES
) {
  let files = 0;
  let bytes = 0;
  return (size) => {
    files += 1;
    bytes += size;
    if (files > maxFiles) {
      throw new Error(
        `too many companion JSON files (limit ${maxFiles})\nFix: use a smaller model`
      );
    }
    if (bytes > maxBytes) {
      throw new Error(
        `companion JSON files are too large (${bytes} bytes; limit ${maxBytes})\nFix: use a smaller model`
      );
    }
  };
}

/**
 * A budget for distinct texture page bytes; throws a Fix-bearing error past [limit].
 * @param {number} [limit]
 * @returns {(bytes: number) => void}
 */
export function textureByteBudget(limit = MAX_TEXTURE_BYTES) {
  let used = 0;
  return (bytes) => {
    used += bytes;
    if (used > limit) {
      throw new Error(
        `textures are too large (${used} bytes; limit ${limit})\nFix: use smaller texture pages`
      );
    }
  };
}

/**
 * A budget for keyform geometry points (warp lattice points, mesh vertices, per keyform and blend
 * shape); throws a Fix-bearing error past [perObject] for one call or [total] overall.
 * @param {number} [perObject] @param {number} [total]
 * @returns {(points: number, what: string) => void}
 */
export function pointBudget(perObject = MAX_KEYFORM_POINTS, total = MAX_MODEL_POINTS) {
  let used = 0;
  return (points, what) => {
    used += points;
    if (points > perObject || used > total) {
      throw new Error(
        `${what} is too large (${points} points, ${used} total; limits ${perObject} per object, ${total} total)\nFix: use a smaller model`
      );
    }
  };
}

// Forms compared by arrEq are always fixed-length per keyform (points, colors, deltas).
const arrEq = (/** @type {any} */ a, /** @type {any} */ b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};
const scalarEq = (/** @type {any} */ a, /** @type {any} */ b) => a === b;
const colorEq = arrEq;
const flagEq = scalarEq;

/** @param {unknown} v @returns {any[]} */
const arr = (v) => (Array.isArray(v) ? v : []);
/** @param {unknown} v @returns {Record<string, any>} */
const asObject = (v) =>
  v && typeof v === 'object' && !Array.isArray(v) ? /** @type {any} */ (v) : {};
/** True when [v] is a number that fits in a finite float32. @param {unknown} v @returns {v is number} */
const isF32 = (v) => typeof v === 'number' && Number.isFinite(Math.fround(v));
/** @param {unknown} v @param {number} fallback @returns {number} */
const num = (v, fallback) => (isF32(v) ? v : fallback);
/** @param {unknown} v @returns {string} */
const text = (v) => (v == null ? '' : String(v));
/** @param {unknown} v @returns {string} */
const idOf = (v) => (typeof v === 'string' ? v : text(asObject(v).Id));

/** @param {any[]} axes */
function axisStrides(axes) {
  const strides = [];
  let size = 1;
  for (const a of axes) {
    strides.push(size);
    size *= a.keys.length;
  }
  return { strides, size };
}

/**
 * Evaluates a P2L grid at [values] with the runtime's snap (0.001) and multilinear weights,
 * calling add(form, weight) for each contributing cell. Exported for unit tests.
 * @param {{ axes: { param: number, keys: number[] }[], cells: { coord: number[], form: any }[] }} grid
 * @param {ArrayLike<number>} values
 * @param {(form: any, weight: number) => void} add
 */
export function evalGridAdd(grid, values, add) {
  const axes = grid.axes;
  if (axes.length === 0) {
    add(grid.cells[0].form, 1);
    return;
  }
  const { strides, size } = axisStrides(axes);
  const dense = new Array(size);
  for (const cell of grid.cells) {
    let at = 0;
    for (let j = 0; j < axes.length; j++) at += cell.coord[j] * strides[j];
    dense[at] = cell.form;
  }
  let base = 0;
  /** @type {[number, number][]} */
  const active = [];
  for (let j = 0; j < axes.length; j++) {
    const keys = axes[j].keys;
    const v = values[axes[j].param];
    const last = keys.length - 1;
    let lo = 0;
    let hi = 0;
    let t = 0;
    if (last > 0 && v > keys[0] && v < keys[last]) {
      let jj = 0;
      while (jj + 1 < last && keys[jj + 1] <= v) jj++;
      if (Math.abs(v - keys[jj]) < KEY_SNAP) {
        lo = hi = jj;
      } else if (Math.abs(v - keys[jj + 1]) < KEY_SNAP) {
        lo = hi = jj + 1;
      } else {
        lo = jj;
        hi = jj + 1;
        t = (v - keys[lo]) / (keys[hi] - keys[lo]);
      }
    } else if (v >= keys[last] && Math.abs(v - keys[last]) < KEY_SNAP) {
      lo = hi = last;
    } else if (v <= keys[0]) {
      lo = hi = 0;
    } else if (v >= keys[last]) {
      lo = hi = last;
    }
    const stride = strides[j];
    base += lo * stride;
    if (lo !== hi && t > 0) active.push([(hi - lo) * stride, t]);
  }
  if (active.length === 0) {
    add(dense[base], 1);
    return;
  }
  const corners = 1 << active.length;
  for (let c = 0; c < corners; c++) {
    let w = 1;
    let at = base;
    for (let a = 0; a < active.length; a++) {
      if ((c >> a) & 1) {
        w *= active[a][1];
        at += active[a][0];
      } else {
        w *= 1 - active[a][1];
      }
    }
    add(dense[at], w);
  }
}

/** @param {any} grid @param {ArrayLike<number>} values */
function evalScalar(grid, values) {
  let acc = 0;
  evalGridAdd(grid, values, (f, w) => {
    acc += f * w;
  });
  return acc;
}

/** @param {any} grid @param {ArrayLike<number>} values @param {number} length */
function evalArray(grid, values, length) {
  const acc = new Float64Array(length);
  evalGridAdd(grid, values, (f, w) => {
    for (let i = 0; i < length; i++) acc[i] += f[i] * w;
  });
  return Array.from(acc);
}

/**
 * Drops axes that do not change [forms]; returns the reduced grid with dense cells.
 * @param {any[]} axes
 * @param {any[]} forms
 * @param {(a: any, b: any) => boolean} equals
 */
export function reduceGrid(axes, forms, equals) {
  const { strides, size } = axisStrides(axes);
  const kept = [];
  for (let j = 0; j < axes.length; j++) {
    const nKeys = axes[j].keys.length;
    const stride = strides[j];
    let invariant = true;
    for (let at = 0; at < size && invariant; at++) {
      if (Math.floor(at / stride) % nKeys !== 0) continue;
      const f0 = forms[at];
      for (let k = 1; k < nKeys; k++) {
        if (!equals(f0, forms[at + k * stride])) {
          invariant = false;
          break;
        }
      }
    }
    if (!invariant) kept.push(j);
  }
  /** @type {number[]} */
  const keptStrides = [];
  let total = 1;
  for (const j of kept) {
    keptStrides.push(total);
    total *= axes[j].keys.length;
  }
  const cells = [];
  for (let at = 0; at < total; at++) {
    const coord = kept.map((j, i) => Math.floor(at / keptStrides[i]) % axes[j].keys.length);
    let orig = 0;
    kept.forEach((j, i) => (orig += coord[i] * strides[j]));
    cells.push({ coord, form: forms[orig] });
  }
  return { axes: kept.map((j) => axes[j]), cells };
}

/**
 * A channel grid over the band axes, or null when the value never changes.
 * @param {any[]} axes
 * @param {any[]} forms
 * @param {(a: any, b: any) => boolean} equals
 */
export function channelGrid(axes, forms, equals) {
  if (forms.length === 0) return null;
  const first = forms[0];
  if (forms.every((f) => equals(first, f))) return null;
  return reduceGrid(axes, forms, equals);
}

/**
 * Geometry grid over the band axes (never null: an empty axis list holds one cell).
 * @param {any[]} axes
 * @param {any[]} forms
 * @param {(a: any, b: any) => boolean} equals
 */
export function formGrid(axes, forms, equals) {
  if (axes.length === 0) return { axes: [], cells: [{ coord: [], form: forms[0] }] };
  return reduceGrid(axes, forms, equals);
}

/**
 * Normalizes a parameter value to its range, wrapping on repeat parameters.
 * @param {{ repeat: boolean, min: number, max: number }} p
 * @param {number} value
 */
export function normalizeParam(p, value) {
  if (p.repeat && p.max > p.min && (value < p.min || value > p.max)) {
    const span = p.max - p.min;
    return ((((value - p.min) % span) + span) % span) + p.min;
  }
  return Math.min(Math.max(value, Math.min(p.min, p.max)), Math.max(p.min, p.max));
}

/**
 * Parses one motion3 Curves[].Segments array into its start point and cubic/linear segments.
 * Returns null when the start point, a segment number, or a segment type is invalid; a truncated
 * final segment is dropped.
 * @param {any[]} segments
 * @returns {{ startTime: number, startValue: number, segments: any[] } | null}
 */
export function parseCurveList(segments) {
  const startTime = segments[0];
  const startValue = segments[1];
  if (!isF32(startTime) || !isF32(startValue)) return null;
  /** @type {any[]} */
  const out = [];
  let i = 2;
  while (i < segments.length) {
    const code = segments[i];
    if (code !== 0 && code !== 1 && code !== 2 && code !== 3) return null;
    const need = code === 1 ? 6 : 2;
    if (i + need >= segments.length) break;
    const nums = Array.from({ length: need }, (_, k) => segments[i + 1 + k]);
    if (!nums.every(isF32)) return null;
    /** @type {any} */
    const seg = { type: code };
    if (code === 1) {
      seg.c1t = nums[0];
      seg.c1v = nums[1];
      seg.c2t = nums[2];
      seg.c2v = nums[3];
      seg.time = nums[4];
      seg.value = nums[5];
    } else {
      seg.time = nums[0];
      seg.value = nums[1];
    }
    out.push(seg);
    i += need + 1;
  }
  return { startTime, startValue, segments: out };
}

const WHITE = [1, 1, 1];
const BLACK = [0, 0, 0];
const addColor = (/** @type {number[]} */ a, /** @type {number[]} */ b) => [
  a[0] + b[0],
  a[1] + b[1],
  a[2] + b[2],
];

/** @param {any[]} table @param {number} idx @param {number[]} fallback */
const pickColor = (table, idx, fallback) => (idx >= 0 && table[idx] ? table[idx] : fallback);

/**
 * @param {Record<string, any>} F
 * @param {{ mul: number[][], scr: number[][] }} colors
 * @param {'warp' | 'rotation' | 'mesh'} kind
 * @param {number} kf keyform index
 * @param {number} V moc3 version
 */
function colorDelta(F, colors, kind, kf, V) {
  // Per-keyform color tables (warpKeyform/meshKeyform.multiplyColor/screenColor) are v5+; on v4 a
  // blend-shape keyform has no color delta, so falling back to base color rows would double them.
  if (!colors || V < 5) return { mul: BLACK, scr: BLACK };
  const mulField = `${kind}Keyform.multiplyColor`;
  const mi = F[mulField][kf];
  const si = F[`${kind}Keyform.screenColor`][kf];
  return { mul: pickColor(colors.mul, mi, BLACK), scr: pickColor(colors.scr, si, BLACK) };
}

/** @param {{ mul: number[][], scr: number[][] } | null} colors @param {number} firstColor @param {number} nKf */
function baseColorForms(colors, firstColor, nKf) {
  const mul = [];
  const scr = [];
  for (let c = 0; c < nKf; c++) {
    mul.push(colors ? pickColor(colors.mul, firstColor + c, WHITE) : WHITE);
    scr.push(colors ? pickColor(colors.scr, firstColor + c, BLACK) : BLACK);
  }
  return { mul, scr };
}

/** @param {Record<string, any>} base @param {any[]} channels @param {ArrayLike<number>} defaults */
function applyChannelBases(base, channels, defaults) {
  for (const ch of channels) {
    if (ch.channel === 0) base.drawOrder = evalScalar(ch.grid, defaults);
    if (ch.channel === 1) base.opacity = evalScalar(ch.grid, defaults);
    if (ch.channel === 2) base.multiply = evalArray(ch.grid, defaults, 3);
    if (ch.channel === 3) base.screen = evalArray(ch.grid, defaults, 3);
  }
}

/**
 * @typedef {{
 *   version: number, warnings: string[], counts: Record<string, number>,
 *   canvas?: { width: number, height: number, originX: number, originY: number, pixelsPerUnit: number }
 * }} ConvertReport
 */

/**
 * `realpathSync.native` (actual on-disk casing) with a fallback to the portable resolver.
 * @param {string} p
 */
function realPath(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return realpathSync(p);
  }
}

/**
 * Converts the Cubism package in [modelDir] (using [model3Name] inside it) to P2LRT v2 bytes.
 * Referenced files must resolve inside [modelDir]; malformed optional companions are skipped
 * with a warning in `report.warnings`.
 * @param {string} modelDir
 * @param {string} [model3Name]
 * @param {{ textureByteLimit?: number }} [options]
 * @returns {{ bytes: Buffer, report: ConvertReport, data: any }}
 */
export function convertModel(modelDir, model3Name = 'layout.model3.json', options = {}) {
  const root = realPath(modelDir);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  /** @type {ConvertReport} */
  const report = { version: 0, warnings: [], counts: {} };
  const useCompanionJson = companionJsonBudget();

  /**
   * Resolves a model3-referenced path, refusing absolute paths, `..` escapes, symlink escapes,
   * and non-files. With `required=false` a missing file returns null.
   * @param {unknown} rel
   * @param {string} what
   * @param {boolean} required
   * @returns {{ full: string, size: number } | null}
   */
  function resolveRef(rel, what, required) {
    if (typeof rel !== 'string' || !rel) {
      if (required)
        throw new Error(`model3.json ${what} path is missing\nFix: check FileReferences`);
      return null;
    }
    if (path.isAbsolute(rel)) {
      throw new Error(
        `${what} "${rel}" is an absolute path; referenced files must be inside the model folder\nFix: use paths relative to model3.json`
      );
    }
    const full = path.resolve(root, rel);
    if (!full.startsWith(prefix)) {
      throw new Error(
        `${what} "${rel}" points outside the model folder\nFix: keep referenced files inside ${root}`
      );
    }
    if (!existsSync(full)) {
      if (required) {
        throw new Error(
          `missing ${what} "${rel}"\nFix: keep every file referenced by model3.json inside ${root}`
        );
      }
      return null;
    }
    const real = realPath(full);
    if (!real.startsWith(prefix)) {
      throw new Error(
        `${what} "${rel}" resolves outside the model folder\nFix: replace the link with a file inside ${root}`
      );
    }
    const st = statSync(real);
    if (!st.isFile()) {
      throw new Error(`${what} "${rel}" is not a file\nFix: reference a regular file`);
    }
    return { full: real, size: st.size };
  }

  /** @param {{ full: string, size: number }} ref @param {string} what @param {number} max */
  function readBuf(ref, what, max) {
    if (ref.size > max) {
      throw new Error(
        `${what} is too large (${ref.size} bytes; limit ${max})\nFix: reduce the file or use a smaller model`
      );
    }
    return readFileSync(ref.full);
  }

  /** @param {Buffer} buf @param {string} rel @param {string} what */
  function parseJson(buf, rel, what) {
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch (err) {
      throw new Error(`invalid JSON in ${what} "${rel}": ${/** @type {Error} */ (err).message}`, {
        cause: err,
      });
    }
  }

  /**
   * Reads an optional companion JSON; a missing file returns null silently, malformed JSON warns.
   * @param {unknown} rel
   * @param {string} what
   */
  function readOptionalJson(rel, what) {
    const ref = resolveRef(rel, what, false);
    if (!ref) return null;
    useCompanionJson(ref.size);
    try {
      return parseJson(readBuf(ref, what, LIMITS.json), String(rel), what);
    } catch (err) {
      report.warnings.push(/** @type {Error} */ (err).message);
      return null;
    }
  }

  const m3Ref = resolveRef(model3Name, 'model3.json', true);
  const m3 = /** @type {any} */ (
    parseJson(
      readBuf(/** @type {any} */ (m3Ref), 'model3.json', LIMITS.json),
      model3Name,
      'model3.json'
    )
  );
  const m3o = asObject(m3);
  const refs = asObject(m3o.FileReferences);
  if (typeof refs.Moc !== 'string' || !refs.Moc) {
    throw new Error(
      'model3.json has no FileReferences.Moc\nFix: point FileReferences.Moc at the model .moc3'
    );
  }
  const mocRef = /** @type {{ full: string, size: number }} */ (resolveRef(refs.Moc, 'moc3', true));
  const moc = parseMoc(readBuf(mocRef, 'moc3', LIMITS.moc), { maxAlloc: LIMITS.moc * 2 });
  const F = /** @type {Record<string, any>} */ (moc.fields);
  const V = moc.version;
  const counts = moc.counts;
  const positionsLen = F['positions'].length;
  /**
   * Checks that [count] entries starting at [start] fit in a pool of [len] entries.
   * @param {number} start @param {number} count @param {number} len @param {string} what
   */
  const checkRange = (start, count, len, what) => {
    // Cubism uses -1 as the first index of an empty range (e.g. firstBinding with count 0).
    if (start === -1 && count === 0) return;
    if (start < 0 || count < 0 || !(start + count <= len)) {
      throw new Error(
        `${what} is out of range (${start}+${count} of ${len})\nFix: re-export the model in Cubism Editor`
      );
    }
  };
  const usePoints = pointBudget();
  const useGridCells = gridCellBudget();
  const useRecords = recordBudget();
  const useTriangles = recordBudget(MAX_MODEL_TRIANGLES);
  const useColors = recordBudget(MAX_COLOR_ENTRIES);
  const useGatedSteps = recordBudget(MAX_MODEL_GATED_STEPS);
  const canvas = moc.canvas;
  const ppu = canvas.pixelsPerUnit;
  const p2lCanvas = {
    width: canvas.width,
    height: canvas.height,
    originX: canvas.width / 2,
    originY: -canvas.height / 2,
    pixelsPerUnit: -1,
  };
  report.version = V;

  // ---- parameters ----
  const nP = counts[5];
  const pIds = /** @type {string[]} */ ([...F['parameter.id']]);
  const pMap = new Map(pIds.map((id, i) => [id, i]));
  /** @type {any[]} */
  const params = [];
  for (let i = 0; i < nP; i++) {
    params.push({
      id: pIds[i],
      name: pIds[i],
      min: F['parameter.min'][i],
      max: F['parameter.max'][i],
      def: F['parameter.default'][i],
      repeat: !!F['parameter.repeat'][i],
      type: F['parameter.type'] ? F['parameter.type'][i] : 0,
    });
  }
  const cdi = asObject(readOptionalJson(refs.DisplayInfo, 'DisplayInfo'));
  for (const rawParam of arr(cdi.Parameters)) {
    const p = asObject(rawParam);
    const i = pMap.get(p.Id);
    if (i !== undefined && typeof p.Name === 'string' && p.Name) params[i].name = p.Name;
  }
  const fullParams = params.map((p) => ({ ...p, blend: p.type === 1 }));
  const defaults = params.map((p) => normalizeParam(p, p.def));

  // ---- bands / keyform helpers ----
  const nParamBindings = counts[13];
  const bindingOwner = new Int32Array(nParamBindings).fill(-1);
  for (let p = 0; p < nP; p++) {
    const first = F['parameter.firstBinding'][p];
    const n = F['parameter.bindingCount'][p];
    checkRange(first, n, nParamBindings, `parameter ${p} bindings`);
    for (let b = first; b < first + n; b++) bindingOwner[b] = p;
  }
  /** @type {Map<number, { param: number, keys: number[] }[]>} */
  const bandAxesCache = new Map();
  /** @param {number} bandIdx */
  const bandAxes = (bandIdx) => {
    const cached = bandAxesCache.get(bandIdx);
    if (cached) return cached;
    checkRange(bandIdx, 1, F['band.firstEntry'].length, `band ${bandIdx}`);
    const first = F['band.firstEntry'][bandIdx];
    const n = F['band.entryCount'][bandIdx];
    checkRange(first, n, F['bindingIndex'].length, `band ${bandIdx} entries`);
    const axes = [];
    for (let e = 0; e < n; e++) {
      const b = F['bindingIndex'][first + e];
      checkRange(b, 1, bindingOwner.length, `band ${bandIdx} binding ${b}`);
      const pid = bindingOwner[b];
      // A binding owned by no parameter never drives a keyform axis (dropping its single key
      // keeps the keyform count; an axis that varies leaves a count mismatch error).
      if (pid < 0) continue;
      const fk = F['binding.firstKey'][b];
      const kc = F['binding.keyCount'][b];
      checkRange(fk, kc, F['keys'].length, `binding ${b} keys`);
      if (kc === 0) {
        throw new Error(`binding ${b} has no keys\nFix: re-export the model in Cubism Editor`);
      }
      axes.push({ param: pid, keys: Array.from(F['keys'].slice(fk, fk + kc)) });
    }
    useRecords(n, `band ${bandIdx} entries`);
    bandAxesCache.set(bandIdx, axes);
    return axes;
  };
  /** @param {any[]} axes @param {string} what */
  const formCount = (axes, what) => {
    let n = 1;
    for (const a of axes) {
      n *= a.keys.length;
      if (n > MAX_GRID_CELLS) {
        throw new Error(
          `${what} keyform grid is too large (${n} cells; limit ${MAX_GRID_CELLS})\nFix: use a smaller model`
        );
      }
    }
    return n;
  };
  // ---- out-of-range inactivity (Cubism hides objects when a binding axis value is outside its keys) ----
  /** @param {number} pIdx @returns {number} */
  const keyTolerance = (pIdx) => {
    const d = F['parameter.decimals'][pIdx];
    const eps = d >= 0 ? Number('1e-' + d) : 10 ** -d;
    return isF32(eps) ? Math.fround(eps) : 0;
  };
  /**
   * Extends an axis with guard keys so the object is inactive outside the Cubism range: active
   * for f32(first - 10^-d) <= v < f32(last + 10^-d). Guard keys are placed in float32 ULP space
   * so each guard pair (and guard to authored key) is at least KEY_SNAP apart in float32; the
   * runtime checks the lower key first with a strict < KEY_SNAP snap, so closer keys steal the
   * snap. A lower guard adds two keys (form 0 below the cutoff, the active form on the cutoff), or
   * one key when the cutoff rounds to the first key. An upper guard adds the active form just
   * before the cutoff when it fits, then the form-0 key on the cutoff; when the cutoff lands
   * within KEY_SNAP of the last key, the trailing authored keys move down a few ULPs instead so
   * the cutoff stays reachable, and a cutoff that rounds to the last key gets a guard just above
   * it.
   * @param {{ param: number, keys: number[] }} axis
   * @returns {{ param: number, keys: number[], origLen: number, lower: number, upper: number }}
   */
  const extendToleranceAxis = (axis) => {
    const base = {
      param: axis.param,
      keys: axis.keys,
      origLen: axis.keys.length,
      lower: 0,
      upper: 0,
    };
    const eps = keyTolerance(axis.param);
    const first = axis.keys[0];
    const last = axis.keys[axis.keys.length - 1];
    const pr = params[axis.param];
    const lowerCut = Math.fround(first - eps);
    const upperCut = Math.fround(last + eps);
    /** @type {number[]} */
    const before = [];
    let lower = lowerCut > pr.min ? (lowerCut < first ? 2 : 1) : 0;
    if (lower === 2) before.push(stepF32(lowerCut, -KEY_SNAP), lowerCut);
    else if (lower === 1) before.push(stepF32(first, -KEY_SNAP));
    let originals = axis.keys.slice();
    /** @type {number[]} */
    const after = [];
    let upper = 0;
    if (upperCut <= pr.max) {
      if (upperCut > last) {
        const pre = stepF32(upperCut, -KEY_SNAP);
        const smallShift = Math.max(1e-6 * Math.abs(last), 1e-9);
        if (pre > last) {
          upper = 2;
          after.push(pre, upperCut);
        } else if (originals.length === 1 && last - pre > smallShift) {
          // A tolerance finer than the runtime's snap (decimals >= 4) leaves no room between the
          // authored key and a cutoff guard; centre the single active key so the upper cutoff is
          // reachable, with one zero guard below it when the lower cutoff is inside the range.
          originals = [pre];
          if (lower) before.length = 0;
          const off = stepF32(pre, -KEY_SNAP);
          lower = off > pr.min ? 1 : 0;
          if (lower) before.push(off);
          upper = 1;
          after.push(upperCut);
        } else if (last - pre <= smallShift) {
          // The cutoff lies within KEY_SNAP of the last key: move the trailing authored keys down
          // (keeping them strictly ordered) so the cutoff key is at least KEY_SNAP from its lower
          // neighbour.
          const shifted = originals.slice();
          const floorKey = before.length ? before[before.length - 1] : -Infinity;
          let limit = pre;
          let i = shifted.length - 1;
          let fitted = true;
          while (i >= 0 && shifted[i] >= limit) {
            if (!(limit > floorKey)) {
              fitted = false;
              break;
            }
            shifted[i] = limit;
            limit = adjacentF32(limit, false);
            i -= 1;
          }
          upper = 1;
          if (fitted) {
            originals = shifted;
            after.push(upperCut);
          } else {
            after.push(stepF32(last, KEY_SNAP));
          }
        } else {
          // Multiple authored keys sit closer than the runtime's snap; keep them unchanged and
          // hide at the nearest reachable key above the last one.
          upper = 1;
          after.push(stepF32(last, KEY_SNAP));
        }
      } else if (pr.max > last) {
        // The cutoff rounded to the last key: keep the authored key active and hide just past it.
        upper = 1;
        after.push(stepF32(last, KEY_SNAP));
      }
    }
    if (!lower && !upper) return base;
    return { ...base, keys: [...before, ...originals, ...after], lower, upper };
  };
  /**
   * Original key index for an extended axis index, or -1 for a form-0 guard key.
   * @param {{ origLen: number, lower: number, upper: number }} ax @param {number} idx
   */
  const origIndexAt = (ax, idx) => {
    if (ax.lower > 0) {
      if (idx < ax.lower) return ax.lower === 2 && idx === 1 ? 0 : -1;
      idx -= ax.lower;
    }
    if (idx < ax.origLen) return idx;
    return ax.upper === 2 && idx - ax.origLen === 0 ? ax.origLen - 1 : -1;
  };
  const nPart = counts[0];
  /** Maximum parent chain depth for parts and deformers. */
  const MAX_CHAIN_DEPTH = 1024;
  // Validate the part forest once (range, cycle, depth) and precompute ancestor enablement so
  // repeated mesh/deformer checks are O(1).
  const partEnabled = new Uint8Array(nPart);
  const partDepth = new Int32Array(nPart);
  {
    const state = new Uint8Array(nPart);
    for (let start = 0; start < nPart; start++) {
      if (state[start] === 2) continue;
      let cur = start;
      /** @type {number[]} */
      const stack = [];
      while (cur >= 0 && cur < nPart && state[cur] === 0) {
        if (stack.length >= MAX_CHAIN_DEPTH) {
          throw new Error(
            `part parent chain is too deep (limit ${MAX_CHAIN_DEPTH})\nFix: re-export the model in Cubism Editor`
          );
        }
        state[cur] = 1;
        stack.push(cur);
        cur = F['part.parent'][cur];
      }
      if (cur >= nPart) checkRange(cur, 1, nPart, 'part reference');
      else if (cur >= 0 && state[cur] === 1) throw new Error('part parent cycle');
      while (stack.length) {
        const i = /** @type {number} */ (stack.pop());
        const parent = F['part.parent'][i];
        const depth = parent >= 0 ? partDepth[parent] + 1 : 1;
        if (depth > MAX_CHAIN_DEPTH) {
          throw new Error(
            `part parent chain is too deep (limit ${MAX_CHAIN_DEPTH})\nFix: re-export the model in Cubism Editor`
          );
        }
        partDepth[i] = depth;
        partEnabled[i] =
          F['part.enabled'][i] !== 0 && (parent < 0 || partEnabled[parent] !== 0) ? 1 : 0;
        state[i] = 2;
      }
    }
  }
  /** @param {number} p @returns {number[]} part indices from [p] up to the root. */
  const partChain = (p) => {
    /** @type {number[]} */
    const chain = [];
    for (let cur = p; cur >= 0; cur = F['part.parent'][cur]) chain.push(cur);
    return chain;
  };
  /** @param {number} p @returns {boolean} */
  const partChainEnabled = (p) => p < 0 || partEnabled[p] !== 0;
  /** @type {Map<number, { param: number, keys: number[], origLen: number, lower: number, upper: number }[]>} */
  const bandGuardAxes = new Map();
  /** @param {number} bandIdx */
  const guardsForBand = (bandIdx) => {
    let axes = bandGuardAxes.get(bandIdx);
    if (!axes) {
      axes = [];
      for (const a of bandAxes(bandIdx)) {
        const e = extendToleranceAxis(a);
        if (e.lower || e.upper) axes.push(e);
      }
      bandGuardAxes.set(bandIdx, axes);
    }
    return axes;
  };
  /**
   * Gated opacity/intensity grid for axes + the part chain's partial band axes, or null when no
   * binding axis can leave its key range. Guard keys carry 0 (or the edge form) so the runtime
   * hides the object outside the Cubism range (the runtime clamps instead of deactivating).
   * Identical (param, keys) axes are combined because both evaluate at the same value.
   * @param {{ param: number, keys: number[] }[]} axes
   * @param {number} partIdx
   * @param {number[]} forms
   * @returns {{ axes: { param: number, keys: number[] }[], cells: { coord: number[], form: number }[] } | null}
   */
  const gatedGridFor = (axes, partIdx, forms) => {
    useRecords(axes.length, `part ${partIdx} gated grid axes`);
    /** @type {({ param: number, keys: number[], origLen: number, lower: number, upper: number, ownIndex?: number })[]} */
    const candidates = axes.map((a, i) => ({ ...extendToleranceAxis(a), ownIndex: i }));
    for (const cur of partChain(partIdx)) {
      useGatedSteps(1, `part ${partIdx} gated grid ancestors`);
      const guardAxes = guardsForBand(F['part.band'][cur]);
      if (guardAxes.length) {
        useGatedSteps(guardAxes.length, `part ${partIdx} gated grid axes`);
        candidates.push(...guardAxes);
      }
    }
    if (candidates.length === 0 || !candidates.some((a) => a.lower || a.upper)) return null;
    /** @type {Set<string>} */
    const seenAxes = new Set();
    const all = [];
    for (const a of candidates) {
      const key = `${a.param}:${a.lower}:${a.upper}:${a.keys.join(',')}`;
      // Own axes index the object's keyform table, so identical own axes stay; ancestor (gate
      // only) axes that repeat an own axis or another ancestor axis can be folded into one.
      if (a.ownIndex === undefined && seenAxes.has(key)) continue;
      seenAxes.add(key);
      all.push(a);
    }
    const lens = all.map((a) => a.keys.length);
    let total = 1;
    for (const l of lens) total *= l;
    useGridCells(total, 'gated');
    const ownStrides = [];
    let stride = 1;
    for (const a of axes) {
      ownStrides.push(stride);
      stride *= a.keys.length;
    }
    const cells = [];
    for (let at = 0; at < total; at++) {
      let rem = at;
      const coord = [];
      let ok = true;
      let kf = 0;
      for (let j = 0; j < all.length; j++) {
        const idx = rem % lens[j];
        rem = Math.floor(rem / lens[j]);
        coord.push(idx);
        const oi = origIndexAt(all[j], idx);
        if (oi < 0) ok = false;
        else if (all[j].ownIndex !== undefined) {
          kf += oi * ownStrides[/** @type {number} */ (all[j].ownIndex)];
        }
      }
      cells.push({ coord, form: ok ? forms[kf] : 0 });
    }
    return { axes: all.map((a) => ({ param: a.param, keys: a.keys })), cells };
  };

  // ---- blend shape tables ----
  const hasBs = V >= 4 && counts[25] > 0;
  // Count 25 is only bounded by a field array (and therefore by the file size) on v4+.
  const bsOwner = hasBs ? new Int32Array(counts[25]).fill(-1) : new Int32Array(0);
  /** @type {number[][]} */
  const bsKeys = [];
  /** @type {number[]} */
  const bsBaseKey = [];
  if (hasBs) {
    for (let p = 0; p < nP; p++) {
      const first = F['parameter.firstBlendShapeBinding'][p];
      const n = F['parameter.blendShapeBindingCount'][p];
      checkRange(first, n, counts[25], `parameter ${p} blend shape bindings`);
      for (let b = first; b < first + n; b++) bsOwner[b] = p;
    }
    for (let b = 0; b < counts[25]; b++) {
      const fk = F['bsBinding.firstKey'][b];
      const kc = F['bsBinding.keyCount'][b];
      if (kc === 0) {
        throw new Error(
          `blend shape binding ${b} has no keys\nFix: re-export the model in Cubism Editor`
        );
      }
      checkRange(fk, kc, F['keys'].length, `blend shape binding ${b} keys`);
      const baseKey = F['bsBinding.baseKey'][b];
      if (!(baseKey >= 0 && baseKey < kc)) {
        throw new Error(
          `blend shape binding ${b} base key ${baseKey} is out of range (0..${kc - 1})\nFix: re-export the model in Cubism Editor`
        );
      }
      useRecords(kc, `blend shape binding ${b} keys`);
      bsKeys.push(Array.from(F['keys'].slice(fk, fk + kc)));
      bsBaseKey.push(baseKey);
    }
  }
  /** @type {{ param: any, points: any[] }[]} */
  const constraints = [];
  const constraintCount = V >= 4 ? counts[30] : 0;
  for (let k = 0; k < constraintCount; k++) {
    const param = F['constraint.parameter'][k];
    checkRange(param, 1, nP, `constraint ${k} parameter`);
    const fv = F['constraint.firstValue'][k];
    const nv = F['constraint.valueCount'][k];
    checkRange(fv, nv, F['constraintValue.key'].length, `constraint ${k} values`);
    useRecords(nv, `constraint ${k} values`);
    const points = [];
    for (let i = 0; i < nv; i++) {
      points.push([F['constraintValue.key'][fv + i], F['constraintValue.weight'][fv + i]]);
    }
    constraints.push({ param, points });
  }
  /** @param {string} tag @param {string} field @param {number} objectCount */
  const targetBindings = (tag, field, objectCount) => {
    /** @type {number[][]} */
    const map = Array.from({ length: objectCount }, () => []);
    const values = F[`${tag}.${field}`];
    const kfBindings = F['bsKeyformBinding.binding'].length;
    for (let t = 0; t < values.length; t++) {
      const obj = values[t];
      checkRange(obj, 1, objectCount, `${tag}.${field}`);
      const first = F[`${tag}.firstBinding`][t];
      const cnt = F[`${tag}.bindingCount`][t];
      checkRange(first, cnt, kfBindings, `${tag}.${field} bindings`);
      useRecords(cnt, `${tag} bindings`);
      for (let i = first; i < first + cnt; i++) map[obj].push(i);
    }
    return map;
  };
  const kb = {
    binding: F['bsKeyformBinding.binding'],
    firstKeyform: F['bsKeyformBinding.firstKeyform'],
    keyformCount: F['bsKeyformBinding.keyformCount'],
    firstConstraintEntry: F['bsKeyformBinding.firstConstraintEntry'],
    constraintEntryCount: F['bsKeyformBinding.constraintEntryCount'],
  };
  /** @param {number} kbIdx */
  const readBsMeta = (kbIdx) => {
    const b = kb.binding[kbIdx];
    checkRange(b, 1, bsKeys.length, `blend shape keyform binding ${kbIdx}`);
    const param = bsOwner[b];
    if (param < 0) {
      throw new Error(
        `blend shape binding ${b} has no owning parameter\nFix: re-export the model in Cubism Editor`
      );
    }
    const keys = bsKeys[b];
    const kfCount = kb.keyformCount[kbIdx];
    if (kfCount !== keys.length) {
      throw new Error(
        `blend shape ${kbIdx}: keyform count ${kfCount} != band ${keys.length}\nFix: re-export the model in Cubism Editor`
      );
    }
    const first = kb.firstConstraintEntry[kbIdx];
    const n = kb.constraintEntryCount[kbIdx];
    checkRange(first, n, F['constraintIndex'].length, `blend shape ${kbIdx} constraints`);
    useRecords(n, `blend shape ${kbIdx} constraints`);
    const limits = [];
    for (let e = first; e < first + n; e++) {
      const c = constraints[F['constraintIndex'][e]];
      if (!c) {
        throw new Error(
          `blend shape ${kbIdx} references a missing constraint\nFix: re-export the model in Cubism Editor`
        );
      }
      useRecords(c.points.length, `blend shape ${kbIdx} constraint points`);
      limits.push({ param: c.param, points: c.points });
    }
    return {
      param,
      keys,
      neutral: bsBaseKey[b],
      firstKf: kb.firstKeyform[kbIdx],
      kfCount,
      limits,
    };
  };

  // ---- colors ----
  /** @type {{ mul: number[][], scr: number[][] } | null} */
  const colors = V >= 4 ? { mul: [], scr: [] } : null;
  if (colors) {
    useColors(counts[23], 'multiply colors');
    useColors(counts[24], 'screen colors');
    for (let i = 0; i < counts[23]; i++) {
      colors.mul.push([F['multiplyColor.r'][i], F['multiplyColor.g'][i], F['multiplyColor.b'][i]]);
    }
    for (let i = 0; i < counts[24]; i++) {
      colors.scr.push([F['screenColor.r'][i], F['screenColor.g'][i], F['screenColor.b'][i]]);
    }
  }

  // ---- spaces ----
  const deformerKind = (/** @type {number} */ i) => F['deformer.kind'][i];
  /** @param {number} parent @param {number} x @param {number} y */
  const convPoint = (parent, x, y) =>
    parent < 0 ? [canvas.originX + x * ppu, canvas.originY + y * ppu] : [x, y];
  /** @param {number} parent @param {number} x @param {number} y */
  const convDelta = (parent, x, y) => (parent < 0 ? [x * ppu, y * ppu] : [x, y]);
  /** @param {number} dIdx */
  const rotScaleFactor = (dIdx) => {
    let p = F['deformer.parent'][dIdx];
    while (p >= 0) {
      if (deformerKind(p) === 1) return 1;
      p = F['deformer.parent'][p];
    }
    return ppu;
  };

  // ---- ancestor activity (Cubism hides meshes under a disabled part or deformer) ----

  // ---- deformers (topologically ordered, parents first) ----
  const nD = counts[1];
  const dParents = Array.from(F['deformer.parent']);
  for (let i = 0; i < nD; i++) {
    if (dParents[i] >= 0) checkRange(dParents[i], 1, nD, `deformer ${i} parent`);
    const part = F['deformer.part'][i];
    if (part >= 0) checkRange(part, 1, nPart, `deformer ${i} part`);
  }
  /** @type {number[]} */
  const dOrder = [];
  const dSeen = new Uint8Array(nD);
  for (let start = 0; start < nD; start++) {
    if (dSeen[start] === 2) continue;
    /** @type {number[]} */
    const stack = [];
    let cur = start;
    while (cur >= 0 && dSeen[cur] !== 2) {
      if (dSeen[cur] === 1) throw new Error('deformer parent cycle');
      if (stack.length >= MAX_CHAIN_DEPTH) {
        throw new Error(
          `deformer parent chain is too deep (limit ${MAX_CHAIN_DEPTH})\nFix: re-export the model in Cubism Editor`
        );
      }
      dSeen[cur] = 1;
      stack.push(cur);
      cur = dParents[cur];
    }
    while (stack.length) {
      const i = /** @type {number} */ (stack.pop());
      dSeen[i] = 2;
      dOrder.push(i);
    }
  }
  const dRemap = new Int32Array(nD).fill(-1);
  dOrder.forEach((orig, idx) => (dRemap[orig] = idx));
  // Enabled state of each deformer chain in topological order (parents first), O(nD) overall.
  const dActive = new Uint8Array(nD);
  const dDepth = new Int32Array(nD);
  for (const orig of dOrder) {
    const part = F['deformer.part'][orig];
    const parent = dParents[orig];
    const depth = parent >= 0 ? dDepth[parent] + 1 : 1;
    if (depth > MAX_CHAIN_DEPTH) {
      throw new Error(
        `deformer parent chain is too deep (limit ${MAX_CHAIN_DEPTH})\nFix: re-export the model in Cubism Editor`
      );
    }
    dDepth[orig] = depth;
    dActive[orig] =
      F['deformer.enabled'][orig] !== 0 &&
      (part < 0 || partEnabled[part] !== 0) &&
      (parent < 0 || dActive[parent] !== 0)
        ? 1
        : 0;
  }
  /** @param {number} d @returns {boolean} */
  const deformerChainActive = (d) => d < 0 || dActive[d] === 1;

  const warpTargets = hasBs ? targetBindings('warpTarget', 'warp', counts[2]) : [];
  const rotTargets = hasBs && V >= 5 ? targetBindings('rotationTarget', 'rotation', counts[3]) : [];
  const meshTargets = hasBs ? targetBindings('meshTarget', 'mesh', counts[4]) : [];
  const partTargets = hasBs && V >= 5 ? targetBindings('partTarget', 'part', counts[0]) : [];

  /** @type {any[]} */
  const deformers = [];
  for (const orig of dOrder) {
    const kind = deformerKind(orig);
    if (kind !== 0 && kind !== 1) {
      throw new Error(
        `deformer ${orig} has unknown kind ${kind}\nFix: re-export the model in Cubism Editor`
      );
    }
    const ki = F['deformer.kindIndex'][orig];
    checkRange(ki, 1, kind === 0 ? counts[2] : counts[3], `deformer ${orig} kindIndex`);
    const parent = dParents[orig] >= 0 ? dRemap[dParents[orig]] : -1;
    const part = F['deformer.part'][orig];
    const visible = F['deformer.visible'][orig] !== 0;
    const enabled = F['deformer.enabled'][orig] !== 0;
    const axes = bandAxes(F['deformer.band'][orig]);
    const nKf = formCount(axes, `deformer ${orig}`);
    if (kind === 0) {
      // warp
      const firstKf = F['warp.firstKeyform'][ki];
      const kfCount = F['warp.keyformCount'][ki];
      if (kfCount !== nKf) {
        throw new Error(`warp ${orig}: keyform count ${kfCount} != band ${nKf}`);
      }
      const columns = F['warp.columns'][ki];
      const rows = F['warp.rows'][ki];
      const pointCount = F['warp.pointCount'][ki];
      if (columns < 0 || rows < 0 || pointCount !== (columns + 1) * (rows + 1)) {
        throw new Error(`warp ${orig}: point count ${pointCount} != (${columns}+1)*(${rows}+1)`);
      }
      const warpKfs = F['warpKeyform.firstPosition'].length;
      checkRange(firstKf, nKf, warpKfs, `warp ${orig} keyforms`);
      usePoints(nKf * pointCount, `warp ${orig} lattice`);
      const wPar = F['deformer.parent'][orig];
      const latticeForms = [];
      const opForms = [];
      const firstColor = F['warp.firstColor'] ? F['warp.firstColor'][ki] : 0;
      for (let c = 0; c < nKf; c++) {
        const kf = firstKf + c;
        const fp = F['warpKeyform.firstPosition'][kf];
        checkRange(fp, 2 * pointCount, positionsLen, `warp ${orig} positions`);
        const pts = new Float32Array(pointCount * 2);
        for (let j = 0; j < pointCount; j++) {
          const [x, y] = convPoint(
            wPar,
            F['positions'][fp + j * 2],
            F['positions'][fp + j * 2 + 1]
          );
          pts[j * 2] = x;
          pts[j * 2 + 1] = y;
        }
        latticeForms.push(pts);
        opForms.push(F['warpKeyform.opacity'][kf]);
      }
      const mulForms = baseColorForms(colors, firstColor, nKf);
      const lattice = formGrid(axes, latticeForms, arrEq);
      const channels = [];
      const opGrid = gatedGridFor(axes, part, opForms) ?? channelGrid(axes, opForms, scalarEq);
      if (opGrid) channels.push({ channel: 1, kind: 0, grid: opGrid });
      const mulGrid = channelGrid(axes, mulForms.mul, colorEq);
      if (mulGrid) channels.push({ channel: 2, kind: 1, grid: mulGrid });
      const scrGrid = channelGrid(axes, mulForms.scr, colorEq);
      if (scrGrid) channels.push({ channel: 3, kind: 1, grid: scrGrid });
      const opacity0 = opForms[0];
      const mul0 = mulForms.mul[0];
      const scr0 = mulForms.scr[0];
      const baseState = { opacity: opacity0, multiply: mul0, screen: scr0 };
      applyChannelBases(baseState, channels, defaults);
      const basePoints = evalArray(lattice, defaults, pointCount * 2);
      const shapes = [];
      for (const kbIdx of warpTargets[ki] ?? []) {
        const meta = readBsMeta(kbIdx);
        checkRange(meta.firstKf, meta.keys.length, warpKfs, `warp ${orig} blend shape keyforms`);
        usePoints(meta.keys.length * pointCount, `warp ${orig} blend shape`);
        const shapeArr = [];
        for (let k = 0; k < meta.keys.length; k++) {
          if (k === meta.neutral) {
            shapeArr.push(null);
            continue;
          }
          const kf = meta.firstKf + k;
          const fp = F['warpKeyform.firstPosition'][kf];
          checkRange(fp, 2 * pointCount, positionsLen, `warp ${orig} blend shape positions`);
          const points = new Array(pointCount * 2);
          for (let j = 0; j < pointCount; j++) {
            const [dx, dy] = convDelta(
              wPar,
              F['positions'][fp + j * 2],
              F['positions'][fp + j * 2 + 1]
            );
            points[j * 2] = basePoints[j * 2] + dx;
            points[j * 2 + 1] = basePoints[j * 2 + 1] + dy;
          }
          const delta = colorDelta(F, /** @type {any} */ (colors), 'warp', kf, V);
          shapeArr.push({
            points,
            opacity: baseState.opacity + F['warpKeyform.opacity'][kf],
            multiply: addColor(baseState.multiply, delta.mul),
            screen: addColor(baseState.screen, delta.scr),
          });
        }
        shapes.push({
          param: meta.param,
          keys: meta.keys,
          neutral: meta.neutral,
          shapes: shapeArr,
          limits: meta.limits,
        });
      }
      const bilinear = F['warp.bilinear'] ? F['warp.bilinear'][ki] !== 0 : false;
      deformers.push({
        kind: 'warp',
        id: F['deformer.id'][orig],
        parent,
        part,
        visible,
        enabled,
        bilinear,
        opacity: opacity0,
        multiply: mul0,
        screen: scr0,
        columns,
        rows,
        lattice,
        channels,
        shapes,
      });
    } else {
      // rotation
      const firstKf = F['rotation.firstKeyform'][ki];
      const kfCount = F['rotation.keyformCount'][ki];
      if (kfCount !== nKf) {
        throw new Error(`rotation ${orig}: keyform count ${kfCount} != band ${nKf}`);
      }
      const rotKfs = F['rotationKeyform.opacity'].length;
      checkRange(firstKf, nKf, rotKfs, `rotation ${orig} keyforms`);
      useRecords(nKf, `rotation ${orig} keyforms`);
      const rPar = F['deformer.parent'][orig];
      const scaleFactor = rotScaleFactor(orig);
      const pivotForms = [];
      const opForms = [];
      const flipXForms = [];
      const flipYForms = [];
      const firstColor = F['rotation.firstColor'] ? F['rotation.firstColor'][ki] : 0;
      for (let c = 0; c < nKf; c++) {
        const kf = firstKf + c;
        const [x, y] = convPoint(
          rPar,
          F['rotationKeyform.originX'][kf],
          F['rotationKeyform.originY'][kf]
        );
        pivotForms.push([
          x,
          y,
          F['rotationKeyform.angle'][kf],
          F['rotationKeyform.scale'][kf] * scaleFactor,
        ]);
        opForms.push(F['rotationKeyform.opacity'][kf]);
        flipXForms.push(F['rotationKeyform.mirrorX'][kf] !== 0);
        flipYForms.push(F['rotationKeyform.mirrorY'][kf] !== 0);
      }
      const mulForms = baseColorForms(colors, firstColor, nKf);
      const pivot = formGrid(axes, pivotForms, arrEq);
      const channels = [];
      const opGrid = gatedGridFor(axes, part, opForms) ?? channelGrid(axes, opForms, scalarEq);
      if (opGrid) channels.push({ channel: 1, kind: 0, grid: opGrid });
      const mulGrid = channelGrid(axes, mulForms.mul, colorEq);
      if (mulGrid) channels.push({ channel: 2, kind: 1, grid: mulGrid });
      const scrGrid = channelGrid(axes, mulForms.scr, colorEq);
      if (scrGrid) channels.push({ channel: 3, kind: 1, grid: scrGrid });
      const fxGrid = channelGrid(axes, flipXForms, flagEq);
      if (fxGrid) channels.push({ channel: 4, kind: 2, grid: fxGrid });
      const fyGrid = channelGrid(axes, flipYForms, flagEq);
      if (fyGrid) channels.push({ channel: 5, kind: 2, grid: fyGrid });
      const opacity0 = opForms[0];
      const mul0 = mulForms.mul[0];
      const scr0 = mulForms.scr[0];
      const flipX0 = flipXForms[0];
      const flipY0 = flipYForms[0];
      const baseState = { opacity: opacity0, multiply: mul0, screen: scr0 };
      applyChannelBases(baseState, channels, defaults);
      const basePivot = evalArray(pivot, defaults, 4);
      const shapes = [];
      for (const kbIdx of rotTargets[ki] ?? []) {
        const meta = readBsMeta(kbIdx);
        checkRange(meta.firstKf, meta.keys.length, rotKfs, `rotation ${orig} blend shape keyforms`);
        useRecords(meta.keys.length, `rotation ${orig} blend shape keyforms`);
        const shapeArr = [];
        for (let k = 0; k < meta.keys.length; k++) {
          if (k === meta.neutral) {
            shapeArr.push(null);
            continue;
          }
          const kf = meta.firstKf + k;
          const [dx, dy] = convDelta(
            rPar,
            F['rotationKeyform.originX'][kf],
            F['rotationKeyform.originY'][kf]
          );
          const delta = colorDelta(F, /** @type {any} */ (colors), 'rotation', kf, V);
          shapeArr.push({
            x: basePivot[0] + dx,
            y: basePivot[1] + dy,
            angle: basePivot[2] + F['rotationKeyform.angle'][kf],
            scale: basePivot[3] + F['rotationKeyform.scale'][kf] * scaleFactor,
            flipX: flipX0,
            flipY: flipY0,
            opacity: baseState.opacity + F['rotationKeyform.opacity'][kf],
            multiply: addColor(baseState.multiply, delta.mul),
            screen: addColor(baseState.screen, delta.scr),
          });
        }
        shapes.push({
          param: meta.param,
          keys: meta.keys,
          neutral: meta.neutral,
          shapes: shapeArr,
          limits: meta.limits,
        });
      }
      deformers.push({
        kind: 'rot',
        id: F['deformer.id'][orig],
        parent,
        part,
        visible,
        enabled,
        flipX: flipX0,
        flipY: flipY0,
        baseAngle: F['rotation.baseAngle'][ki],
        opacity: opacity0,
        multiply: mul0,
        screen: scr0,
        pivot,
        channels,
        shapes,
      });
    }
  }

  // ---- meshes ----
  const nM = counts[4];
  /** @type {any[]} */
  const meshes = [];
  for (let i = 0; i < nM; i++) {
    const dRaw = F['mesh.deformer'][i];
    if (dRaw >= 0) checkRange(dRaw, 1, nD, `mesh ${i} deformer`);
    const meshPart = F['mesh.part'][i];
    if (meshPart >= 0) checkRange(meshPart, 1, nPart, `mesh ${i} part`);
    const parent = dRaw >= 0 ? dRemap[dRaw] : -1;
    const axes = bandAxes(F['mesh.band'][i]);
    const nKf = formCount(axes, `mesh ${i}`);
    const kfCount = F['mesh.keyformCount'][i];
    if (kfCount !== nKf) throw new Error(`mesh ${i}: keyform count ${kfCount} != band ${nKf}`);
    const firstKf = F['mesh.firstKeyform'][i];
    const Vcount = F['mesh.vertexCount'][i];
    const firstUv = F['mesh.firstUv'][i];
    const idxStart = F['mesh.firstTriangleIndex'][i];
    const idxCount = F['mesh.triangleIndexCount'][i];
    const meshKfs = F['meshKeyform.firstPosition'].length;
    checkRange(firstKf, nKf, meshKfs, `mesh ${i} keyforms`);
    checkRange(firstUv, 2 * Vcount, F['uvs'].length, `mesh ${i} uvs`);
    checkRange(idxStart, idxCount, F['triangleIndices'].length, `mesh ${i} indices`);
    useTriangles(idxCount, `mesh ${i} indices`);
    usePoints(nKf * Math.max(1, Vcount), `mesh ${i} keyforms`);
    const fp0 = F['meshKeyform.firstPosition'][firstKf];
    checkRange(fp0, 2 * Vcount, positionsLen, `mesh ${i} positions`);
    const restRaw = F['positions'].slice(fp0, fp0 + 2 * Vcount);
    const rest = new Float32Array(2 * Vcount);
    for (let j = 0; j < Vcount; j++) {
      const [x, y] = convPoint(parent, restRaw[j * 2], restRaw[j * 2 + 1]);
      rest[j * 2] = x;
      rest[j * 2 + 1] = y;
    }
    const doForms = [];
    const opForms = [];
    const deltaForms = [];
    const firstColor = F['mesh.firstColor'] ? F['mesh.firstColor'][i] : 0;
    for (let c = 0; c < nKf; c++) {
      const kf = firstKf + c;
      const fp = F['meshKeyform.firstPosition'][kf];
      checkRange(fp, 2 * Vcount, positionsLen, `mesh ${i} positions`);
      const d = new Float32Array(2 * Vcount);
      for (let j = 0; j < Vcount; j++) {
        const [dx, dy] = convDelta(
          parent,
          F['positions'][fp + j * 2] - restRaw[j * 2],
          F['positions'][fp + j * 2 + 1] - restRaw[j * 2 + 1]
        );
        d[j * 2] = dx;
        d[j * 2 + 1] = dy;
      }
      deltaForms.push(d);
      doForms.push(F['meshKeyform.drawOrder'][kf]);
      opForms.push(F['meshKeyform.opacity'][kf]);
    }
    const mulForms = baseColorForms(colors, firstColor, nKf);
    let offsets = null;
    const anyDelta = axes.length > 0 && deltaForms.some((d) => d.some((x) => x !== 0));
    if (anyDelta) offsets = reduceGrid(axes, deltaForms, arrEq);
    const channels = [];
    const doGrid = channelGrid(axes, doForms, scalarEq);
    if (doGrid) channels.push({ channel: 0, kind: 0, grid: doGrid });
    const opGrid = gatedGridFor(axes, meshPart, opForms) ?? channelGrid(axes, opForms, scalarEq);
    if (opGrid) channels.push({ channel: 1, kind: 0, grid: opGrid });
    const mulGrid = channelGrid(axes, mulForms.mul, colorEq);
    if (mulGrid) channels.push({ channel: 2, kind: 1, grid: mulGrid });
    const scrGrid = channelGrid(axes, mulForms.scr, colorEq);
    if (scrGrid) channels.push({ channel: 3, kind: 1, grid: scrGrid });
    const drawOrder0 = doForms[0];
    const opacity0 = opForms[0];
    const mul0 = mulForms.mul[0];
    const scr0 = mulForms.scr[0];
    const baseState = { drawOrder: drawOrder0, opacity: opacity0, multiply: mul0, screen: scr0 };
    applyChannelBases(baseState, channels, defaults);
    const baseOffsets = offsets
      ? evalArray(offsets, defaults, 2 * Vcount)
      : new Array(2 * Vcount).fill(0);
    const shapes = [];
    for (const kbIdx of meshTargets[i] ?? []) {
      const meta = readBsMeta(kbIdx);
      checkRange(meta.firstKf, meta.keys.length, meshKfs, `mesh ${i} blend shape keyforms`);
      usePoints(meta.keys.length * Math.max(1, Vcount), `mesh ${i} blend shape`);
      const shapeArr = [];
      for (let k = 0; k < meta.keys.length; k++) {
        if (k === meta.neutral) {
          shapeArr.push(null);
          continue;
        }
        const kf = meta.firstKf + k;
        const fp = F['meshKeyform.firstPosition'][kf];
        checkRange(fp, 2 * Vcount, positionsLen, `mesh ${i} blend shape positions`);
        const deltas = new Array(2 * Vcount);
        for (let j = 0; j < Vcount; j++) {
          const [dx, dy] = convDelta(
            parent,
            F['positions'][fp + j * 2],
            F['positions'][fp + j * 2 + 1]
          );
          deltas[j * 2] = baseOffsets[j * 2] + dx;
          deltas[j * 2 + 1] = baseOffsets[j * 2 + 1] + dy;
        }
        const delta = colorDelta(F, /** @type {any} */ (colors), 'mesh', kf, V);
        shapeArr.push({
          deltas,
          drawOrder: baseState.drawOrder + F['meshKeyform.drawOrder'][kf],
          opacity: baseState.opacity + F['meshKeyform.opacity'][kf],
          multiply: addColor(baseState.multiply, delta.mul),
          screen: addColor(baseState.screen, delta.scr),
        });
      }
      shapes.push({
        param: meta.param,
        keys: meta.keys,
        neutral: meta.neutral,
        shapes: shapeArr,
        limits: meta.limits,
      });
    }
    // masks / blend
    const firstMask = F['mesh.firstMask'][i];
    const maskCount = F['mesh.maskCount'][i];
    checkRange(firstMask, maskCount, F['maskEntries'].length, `mesh ${i} masks`);
    useRecords(maskCount, `mesh ${i} masks`);
    const maskedBy = [];
    for (let k = 0; k < maskCount; k++) {
      const m = F['maskEntries'][firstMask + k];
      if (m >= 0) {
        checkRange(m, 1, nM, `mesh ${i} mask`);
        maskedBy.push(m);
      }
    }
    const mflags = F['mesh.flags'][i];
    const invertMask = (mflags & 8) !== 0;
    const culling = (mflags & 4) === 0;
    const visible =
      F['mesh.visible'][i] !== 0 &&
      F['mesh.enabled'][i] !== 0 &&
      partChainEnabled(meshPart) &&
      deformerChainActive(dRaw);
    let blend = 0;
    let alphaBlend = 0;
    if (V >= 6 && F['mesh.blendMode']) {
      const code = F['mesh.blendMode'][i];
      blend = code & 0xff;
      alphaBlend = (code >>> 8) & 0xff;
    } else {
      if (mflags & 1) blend = 1;
      else if (mflags & 2) blend = 2;
    }
    const uvs = new Float32Array(2 * Vcount);
    for (let j = 0; j < 2 * Vcount; j++) uvs[j] = F['uvs'][firstUv + j];
    const indices = new Uint32Array(idxCount);
    for (let j = 0; j < idxCount; j++) {
      const vi = F['triangleIndices'][idxStart + j];
      if (!(vi >= 0 && vi < Vcount)) {
        throw new Error(
          `mesh ${i} index ${vi} is out of range (${Vcount} vertices)\nFix: re-export the model in Cubism Editor`
        );
      }
      indices[j] = vi;
    }
    meshes.push({
      id: F['mesh.id'][i],
      name: F['mesh.id'][i],
      parent,
      blend,
      alphaBlend,
      maskedBy,
      invertMask,
      culling,
      visible,
      page: F['mesh.texture'][i],
      positions: rest,
      uvs,
      indices,
      offsets,
      channels,
      drawOrder: drawOrder0,
      opacity: opacity0,
      multiply: mul0,
      screen: scr0,
      shapes,
    });
  }

  // ---- parts ----
  const partIds = /** @type {string[]} */ ([...F['part.id']]);
  const partIndex = new Map(partIds.map((id, i) => [id, i]));
  /** @type {{ kind: number, target: number }[][]} */
  const partChildren = Array.from({ length: nPart }, () => []);
  for (let p = 0; p < nPart; p++) {
    const parent = F['part.parent'][p];
    if (parent >= 0 && parent < nPart) partChildren[parent].push({ kind: 0, target: p });
  }
  for (let m = 0; m < nM; m++) {
    const parent = F['mesh.part'][m];
    if (parent >= 0 && parent < nPart) partChildren[parent].push({ kind: 1, target: m });
  }
  /** @type {any[]} */
  const parts = [];
  for (let i = 0; i < nPart; i++) {
    const axes = bandAxes(F['part.band'][i]);
    useRecords(axes.length, `part ${i} axes`);
    const nKf = formCount(axes, `part ${i}`);
    const kfCount = F['part.keyformCount'][i];
    if (kfCount !== nKf) throw new Error(`part ${i}: keyform count ${kfCount} != band ${nKf}`);
    const firstKf = F['part.firstKeyform'][i];
    const partKfs = F['partKeyform.drawOrder'].length;
    checkRange(firstKf, nKf, partKfs, `part ${i} keyforms`);
    useRecords(nKf, `part ${i} keyforms`);
    const doForms = [];
    for (let c = 0; c < nKf; c++) doForms.push(F['partKeyform.drawOrder'][firstKf + c]);
    const channels = [];
    const doGrid = channelGrid(axes, doForms, scalarEq);
    if (doGrid) channels.push({ channel: 0, kind: 0, grid: doGrid });
    const drawOrder0 = Math.round(doForms[0]);
    const baseDrawOrder = doGrid ? evalScalar(doGrid, defaults) : drawOrder0;
    const children = partChildren[i];
    const shapes = [];
    for (const kbIdx of partTargets[i] ?? []) {
      const meta = readBsMeta(kbIdx);
      checkRange(meta.firstKf, meta.keys.length, partKfs, `part ${i} blend shape keyforms`);
      useRecords(meta.keys.length, `part ${i} blend shape keyforms`);
      const shapeArr = [];
      for (let k = 0; k < meta.keys.length; k++) {
        if (k === meta.neutral) {
          shapeArr.push(null);
          continue;
        }
        const kf = meta.firstKf + k;
        shapeArr.push({
          drawOrder: baseDrawOrder + F['partKeyform.drawOrder'][kf],
          opacity: 1,
          multiply: WHITE,
          screen: BLACK,
        });
      }
      shapes.push({
        param: meta.param,
        keys: meta.keys,
        neutral: meta.neutral,
        shapes: shapeArr,
        limits: meta.limits,
      });
    }
    parts.push({
      id: partIds[i],
      name: partIds[i],
      visible: F['part.initiallyVisible'][i] !== 0,
      groupMode: 0,
      drawOrder: drawOrder0,
      children,
      channels,
      composite: {
        blend: 0,
        alphaBlend: 0,
        maskMesh: [],
        maskPart: [],
        invert: false,
        opacity: 1,
        multiply: WHITE,
        screen: BLACK,
      },
      shapes,
    });
  }

  // ---- draw tree ----
  const nGroups = counts[18];
  const gObjKind = F['groupObject.kind'];
  const gObjIndex = F['groupObject.index'];
  const gObjNested = F['groupObject.nestedGroup'];
  const gFirst = F['group.firstObject'];
  const gCount = F['group.objectCount'];
  const MAX_DRAW_DEPTH = 256;
  const MAX_DRAW_NODES = 1 << 18;
  /** @type {Set<number>} */
  const seenGroups = new Set();
  let drawNodes = 0;
  /**
   * @param {number} gi @param {number} part @param {number} drawOrder
   * @param {Set<number>} [visiting] @param {number} [depth]
   * @returns {any}
   */
  const buildGroup = (gi, part, drawOrder, visiting = new Set(), depth = 0) => {
    if (visiting.has(gi)) throw new Error('draw group cycle');
    if (depth > MAX_DRAW_DEPTH) {
      throw new Error(
        `draw group nesting is too deep (limit ${MAX_DRAW_DEPTH})\nFix: re-export the model in Cubism Editor`
      );
    }
    if (seenGroups.has(gi)) {
      throw new Error(
        `draw group ${gi} is referenced more than once\nFix: re-export the model in Cubism Editor`
      );
    }
    seenGroups.add(gi);
    visiting.add(gi);
    if (++drawNodes > MAX_DRAW_NODES) {
      throw new Error(
        `draw tree is too large (limit ${MAX_DRAW_NODES} nodes)\nFix: use a smaller model`
      );
    }
    const children = [];
    const first = gFirst[gi];
    const cnt = gCount[gi];
    checkRange(first, cnt, gObjKind.length, `group ${gi} objects`);
    for (let k = 0; k < cnt; k++) {
      if (++drawNodes > MAX_DRAW_NODES) {
        throw new Error(
          `draw tree is too large (limit ${MAX_DRAW_NODES} nodes)\nFix: use a smaller model`
        );
      }
      const kind = gObjKind[first + k];
      const idx = gObjIndex[first + k];
      if (kind === 0) {
        checkRange(idx, 1, meshes.length, `group ${gi} mesh`);
        children.push({ mesh: idx });
      } else {
        const nested = gObjNested[first + k];
        checkRange(nested, 1, nGroups, `group ${gi} nested group`);
        checkRange(idx, 1, nPart, `group ${gi} part`);
        const partDo = F['part.firstKeyform'][idx];
        children.push({
          group: {
            part: idx,
            drawOrder: Math.round(F['partKeyform.drawOrder'][partDo]),
            channels: [],
            composite: null,
            children: buildGroup(nested, idx, 0, visiting, depth + 1).children,
          },
        });
      }
    }
    visiting.delete(gi);
    return { part, drawOrder, channels: [], composite: null, children };
  };
  const drawTree =
    nGroups > 0
      ? buildGroup(0, -1, DEFAULT_DRAW_ORDER)
      : {
          part: -1,
          drawOrder: DEFAULT_DRAW_ORDER,
          channels: [],
          composite: null,
          children: meshes.map((_, i) => ({ mesh: i })),
        };

  // ---- glues ----
  /** @type {any[]} */
  const glues = [];
  for (let g = 0; g < counts[20]; g++) {
    const axes = bandAxes(F['glue.band'][g]);
    const nKf = formCount(axes, `glue ${g}`);
    const kfCount = F['glue.keyformCount'][g];
    if (kfCount !== nKf) throw new Error(`glue ${g}: keyform count ${kfCount} != band ${nKf}`);
    const firstKf = F['glue.firstKeyform'][g];
    checkRange(firstKf, nKf, F['glueKeyform.intensity'].length, `glue ${g} keyforms`);
    useRecords(nKf, `glue ${g} keyforms`);
    const intForms = [];
    for (let c = 0; c < nKf; c++) intForms.push(F['glueKeyform.intensity'][firstKf + c]);
    const channels = [];
    const intGrid = gatedGridFor(axes, -1, intForms) ?? channelGrid(axes, intForms, scalarEq);
    if (intGrid) channels.push({ channel: 6, kind: 0, grid: intGrid });
    const pairs = [];
    const firstInfo = F['glue.firstInfo'][g];
    const infoCount = F['glue.infoCount'][g];
    const pairCount = Math.floor(infoCount / 2);
    checkRange(firstInfo, pairCount * 2, F['glueInfo.vertex'].length, `glue ${g} info`);
    useRecords(pairCount, `glue ${g} pairs`);
    for (let p = 0; p < pairCount; p++) {
      const e = firstInfo + 2 * p;
      pairs.push({
        a: F['glueInfo.vertex'][e],
        b: F['glueInfo.vertex'][e + 1],
        weightA: F['glueInfo.weight'][e],
        weightB: F['glueInfo.weight'][e + 1],
      });
    }
    const meshA = F['glue.meshA'][g];
    const meshB = F['glue.meshB'][g];
    checkRange(meshA, 1, nM, `glue ${g} meshA`);
    checkRange(meshB, 1, nM, `glue ${g} meshB`);
    glues.push({
      id: F['glue.id'][g],
      meshA,
      meshB,
      intensity: intForms[0],
      pairs,
      channels,
    });
  }
  // P2LRT GLUE has no blend-shape binding form, so Cubism v5+ glue targets cannot be converted.
  const nGlueTargets = V >= 5 ? counts[34] : 0;
  let glueTargetBindings = 0;
  for (let t = 0; t < nGlueTargets; t++) {
    glueTargetBindings += Math.max(0, F['glueTarget.bindingCount'][t] | 0);
  }
  if (glueTargetBindings > 0) {
    report.warnings.push(
      `${glueTargetBindings} glue blend-shape binding(s) were skipped (not supported by the P2L runtime)`
    );
  }

  // ---- textures ----
  /** @type {any[]} */
  const textures = [];
  /** @type {Map<string, any>} */
  const texturePages = new Map();
  const useTextureBytes = textureByteBudget(options.textureByteLimit);
  for (const rel of arr(refs.Textures)) {
    if (textures.length >= MAX_TEXTURES) {
      throw new Error(`too many textures (limit ${MAX_TEXTURES})\nFix: use fewer texture pages`);
    }
    const ref = /** @type {{ full: string, size: number }} */ (resolveRef(rel, 'texture', true));
    let page = texturePages.get(ref.full);
    if (!page) {
      const buf = readBuf(ref, 'texture', LIMITS.texture);
      if (buf.length < 24 || buf.toString('latin1', 1, 4) !== 'PNG') {
        throw new Error(`texture "${text(rel)}" is not a PNG\nFix: export texture pages as PNG`);
      }
      useTextureBytes(buf.length);
      page = {
        kind: 0,
        width: buf.readUInt32BE(16),
        height: buf.readUInt32BE(20),
        bytes: buf,
      };
      texturePages.set(ref.full, page);
    }
    textures.push(page);
  }

  // ---- physics3 ----
  /** @type {{ fps: number, groups: any[], usesY: boolean }} */
  const physics = { fps: 0, groups: [], usesY: false };
  const pj = asObject(readOptionalJson(refs.Physics, 'Physics'));
  const pjMeta = asObject(pj.Meta);
  const dict = new Map(
    arr(pjMeta.PhysicsDictionary)
      .filter((raw) => raw && typeof raw === 'object' && !Array.isArray(raw))
      .map((raw) => {
        const d = asObject(raw);
        return [text(d.Id), text(d.Name)];
      })
  );
  /** @param {unknown} t */
  const srcType = (t) => (t === 'X' ? 0 : t === 'Angle' ? 1 : t === 'Y' ? 2 : 0);
  physics.fps = num(pjMeta.Fps, 0);
  for (const rawSetting of arr(pj.PhysicsSettings)) {
    if (!rawSetting || typeof rawSetting !== 'object' || Array.isArray(rawSetting)) continue;
    const s = asObject(rawSetting);
    const inputs = [];
    for (const rawInput of arr(s.Input)) {
      const inp = asObject(rawInput);
      const pid = pMap.get(asObject(inp.Source).Id);
      if (pid === undefined) continue;
      inputs.push({
        param: pid,
        weight: num(inp.Weight, 1),
        source: srcType(inp.Type),
        reflect: !!inp.Reflect,
      });
    }
    const verts = arr(s.Vertices);
    const outputs = [];
    let skippedOutputs = 0;
    for (const rawOutput of arr(s.Output)) {
      const out = asObject(rawOutput);
      const pid = pMap.get(asObject(out.Destination).Id);
      if (pid === undefined) continue;
      const vertex = out.VertexIndex;
      if (!Number.isInteger(vertex) || vertex < 0 || vertex >= verts.length) {
        skippedOutputs += 1;
        continue;
      }
      outputs.push({
        param: pid,
        vertex,
        scale: num(out.Scale, 1),
        weight: num(out.Weight, 1),
        source: srcType(out.Type),
        reflect: !!out.Reflect,
      });
    }
    const settingId = text(s.Id);
    if (skippedOutputs > 0) {
      report.warnings.push(
        `physics "${settingId}" has ${skippedOutputs} output(s) with an invalid vertex index; skipped`
      );
    }
    const segments = [];
    for (let i = 1; i < verts.length; i++) {
      const a = asObject(asObject(verts[i - 1]).Position);
      const b = asObject(asObject(verts[i]).Position);
      const v = asObject(verts[i]);
      segments.push({
        length: Math.hypot(num(b.X, 0) - num(a.X, 0), num(b.Y, 0) - num(a.Y, 0)),
        mobility: num(v.Mobility, 1),
        delay: num(v.Delay, 1),
        acceleration: num(v.Acceleration, 1),
      });
    }
    const norm = asObject(s.Normalization);
    const pn = asObject(norm.Position);
    const an = asObject(norm.Angle);
    const group = {
      id: settingId,
      name: text(dict.get(settingId) ?? settingId),
      inputs,
      outputs,
      segments,
      normalization: {
        posMin: num(pn.Minimum, 0),
        posDef: num(pn.Default, 0),
        posMax: num(pn.Maximum, 0),
        angMin: num(an.Minimum, 0),
        angDef: num(an.Default, 0),
        angMax: num(an.Maximum, 0),
      },
    };
    if (inputs.some((x) => x.source === 2) || outputs.some((x) => x.source === 2)) {
      physics.usesY = true;
    }
    physics.groups.push(group);
  }

  // ---- expressions ----
  /** @param {unknown} file @returns {string} */
  const baseName = (file) => path.posix.basename(text(file).replace(/\\/g, '/'));
  const mocBase = baseName(refs.Moc).replace(/\.moc3$/i, '');
  /** @type {any[]} */
  const expressions = [];
  for (const e of arr(refs.Expressions)) {
    const entry = asObject(e);
    if (!entry.File) continue;
    const ej = asObject(readOptionalJson(entry.File, 'Expression'));
    let id = baseName(entry.File).replace(/\.exp3\.json$/i, '');
    if (id.startsWith(mocBase + '.')) id = id.slice(mocBase.length + 1);
    const params = [];
    for (const rawParam of arr(ej.Parameters)) {
      const p = asObject(rawParam);
      const pid = pMap.get(p.Id);
      if (pid === undefined) continue;
      const blend = p.Blend === 'Multiply' ? 1 : p.Blend === 'Overwrite' ? 2 : 0;
      params.push({ param: pid, blend, value: num(p.Value, 0) });
    }
    if (params.length === 0) continue;
    expressions.push({
      id,
      name: typeof entry.Name === 'string' && entry.Name ? entry.Name : id,
      fadeIn: num(ej.FadeInTime, 0.5),
      fadeOut: num(ej.FadeOutTime, 0.5),
      params,
    });
  }

  // ---- clips (motion3) ----
  /** @type {any[]} */
  const clips = [];
  /** @type {any[]} */
  const cext = [];
  /** @param {any} meta @param {any} entry @param {string} key */
  const clipFade = (meta, entry, key) => {
    // Cubism SDK: the model3.json motion entry's FadeInTime/FadeOutTime overrides motion3 Meta.
    const v = num(entry[key], num(meta[key], 1));
    return v < 0 ? -1 : v;
  };
  const motions = asObject(refs.Motions);
  /** @param {string} file @returns {string} */
  const motionStem = (file) =>
    /** @type {string} */ (file.split(/[\\/]/).pop()).replace(/\.motion3\.json$/i, '') || 'motion';
  /** Clip ids must be unique across named groups and unnamed-group file stems. */
  const usedClipIds = new Set();
  const groupAliases = new Set(Object.keys(motions).filter(Boolean));
  for (const [groupName, entries] of Object.entries(motions)) {
    const list = arr(entries);
    list.forEach((rawEntry, idx) => {
      const entry = asObject(rawEntry);
      if (!entry.File) return;
      const mjRaw = readOptionalJson(entry.File, 'Motion');
      if (!mjRaw) return;
      const mj = asObject(mjRaw);
      const meta = asObject(mj.Meta);
      /** @type {string} */
      let clipId;
      if (groupName) {
        clipId = list.length === 1 ? groupName : `${groupName}#${idx}`;
      } else {
        // Unnamed motion groups (common in VTube Studio exports) name clips by file stem.
        clipId = motionStem(entry.File);
      }
      const baseId = clipId;
      for (
        let n = 1;
        usedClipIds.has(clipId) || (clipId !== groupName && groupAliases.has(clipId));
        n++
      ) {
        clipId = `${baseId}#${n}`;
      }
      usedClipIds.add(clipId);
      const curves = [];
      const targetCurves = [];
      const curveFades = [];
      for (const curve of arr(mj.Curves)) {
        const c = asObject(curve);
        const target = c.Target;
        const parsed = parseCurveList(arr(c.Segments));
        if (!parsed) {
          report.warnings.push(
            `motion "${text(entry.File)}" curve "${text(c.Id)}" has invalid segments; skipped`
          );
          continue;
        }
        if (target === 'Parameter') {
          const pid = pMap.get(c.Id);
          if (pid === undefined) continue;
          const ci = curves.length;
          curves.push({ param: pid, ...parsed });
          if (isF32(c.FadeInTime) || isF32(c.FadeOutTime)) {
            curveFades.push({
              curve: ci,
              fadeIn: num(c.FadeInTime, -1),
              fadeOut: num(c.FadeOutTime, -1),
            });
          }
        } else if (target === 'PartOpacity') {
          const partIdx = partIndex.get(c.Id);
          if (partIdx === undefined) continue;
          targetCurves.push({
            target: 1,
            part: partIdx,
            fadeIn: num(c.FadeInTime, -1),
            fadeOut: num(c.FadeOutTime, -1),
            ...parsed,
          });
        } else if (target === 'Model') {
          targetCurves.push({
            target: c.Id === 'EyeBlink' ? 3 : c.Id === 'LipSync' ? 4 : 2,
            part: -1,
            fadeIn: num(c.FadeInTime, -1),
            fadeOut: num(c.FadeOutTime, -1),
            ...parsed,
          });
        }
      }
      const events = arr(mj.UserData)
        .filter((rawEvent) => rawEvent && typeof rawEvent === 'object')
        .map((rawEvent) => {
          const ev = asObject(rawEvent);
          return { time: num(ev.Time, 0), value: text(ev.Value) };
        })
        .sort((a, b) => a.time - b.time);
      const clipIndex = clips.length;
      clips.push({
        id: clipId,
        name: groupName || clipId,
        group: groupName,
        duration: num(meta.Duration, 0),
        fps: num(meta.Fps, 30),
        loop: !!meta.Loop,
        fadeIn: clipFade(meta, entry, 'FadeInTime'),
        fadeOut: clipFade(meta, entry, 'FadeOutTime'),
        curves,
      });
      if (events.length || targetCurves.length || curveFades.length) {
        cext.push({ clip: clipIndex, events, targetCurves, fades: curveFades });
      }
    });
  }

  // ---- roles ----
  const pGroups = arr(m3o.Groups).filter((g) => asObject(g).Target === 'Parameter');
  /** @param {string} name @param {string[]} fallback */
  const paramGroup = (name, fallback) => {
    const ids = arr(asObject(pGroups.find((g) => asObject(g).Name === name)).Ids);
    return ids.length ? ids : fallback;
  };
  const standard = [
    ['EyeBlink', paramGroup('EyeBlink', ['ParamEyeLOpen', 'ParamEyeROpen'])],
    ['LipSync', paramGroup('LipSync', ['ParamMouthOpenY'])],
    ['Breath', ['ParamBreath']],
    ['AngleX', ['ParamAngleX']],
    ['AngleY', ['ParamAngleY']],
    ['AngleZ', ['ParamAngleZ']],
    ['BodyAngleX', ['ParamBodyAngleX']],
    ['EyeBallX', ['ParamEyeBallX']],
    ['EyeBallY', ['ParamEyeBallY']],
  ];
  for (const g of pGroups) {
    const name = asObject(g).Name;
    if (typeof name === 'string' && name && name !== 'EyeBlink' && name !== 'LipSync') {
      standard.push([name, arr(asObject(g).Ids)]);
    }
  }
  /** @type {any[]} */
  const roles = [];
  for (const [role, ids] of standard) {
    /** @type {number[]} */
    const resolved = [];
    for (const id of arr(ids)) {
      const i = pMap.get(id);
      if (i !== undefined && !resolved.includes(i)) resolved.push(i);
    }
    if (resolved.length) roles.push({ role, params: resolved });
  }

  // ---- hit areas ----
  /** @type {any[]} */
  const hitAreas = [];
  const meshIndex = new Map(meshes.map((m, i) => [m.id, i]));
  if (Array.isArray(m3o.HitAreas)) {
    /** @type {Map<string, number[]>} */
    const byName = new Map();
    for (const h of m3o.HitAreas) {
      const entry = asObject(h);
      const mi = meshIndex.get(entry.Id);
      if (mi === undefined) continue;
      const name = typeof entry.Name === 'string' && entry.Name ? entry.Name : text(entry.Id);
      if (!byName.has(name)) byName.set(name, []);
      /** @type {number[]} */ (byName.get(name)).push(mi);
    }
    for (const [name, list] of byName) hitAreas.push({ id: name, name, meshes: list });
  } else {
    // PSD2Live export fallback (HITA spec): head = face meshes; body = topwear, else neck or
    // bottomwear. Mirrors what the project-side exporter writes when model3 has no HitAreas.
    /** @param {RegExp} re */
    const byMask = (re) =>
      meshes
        .map((m, i) => ({ m, i }))
        .filter(({ m }) => re.test(m.id))
        .map(({ i }) => i);
    let head = byMask(/face$/i);
    if (!head.length) head = byMask(/face/i);
    let body = byMask(/topwear/i);
    if (!body.length) body = byMask(/neck/i);
    if (!body.length) body = byMask(/bottomwear/i);
    if (head.length) hitAreas.push({ id: 'HitAreaHead', name: 'HitAreaHead', meshes: head });
    if (body.length) hitAreas.push({ id: 'HitAreaBody', name: 'HitAreaBody', meshes: body });
  }

  // ---- pose3 ----
  let pose = null;
  const pjPose = asObject(readOptionalJson(refs.Pose, 'Pose'));
  /** @type {any[]} */
  const poseGroups = [];
  for (const rawGroup of arr(pjPose.Groups)) {
    const entries = [];
    for (const raw of arr(rawGroup)) {
      const pi = partIndex.get(idOf(raw));
      if (pi === undefined) continue;
      const rawObj = asObject(raw);
      const links = arr(rawObj.Link ?? rawObj.Links)
        .map((l) => partIndex.get(idOf(l)))
        .filter((x) => x !== undefined);
      entries.push({ part: pi, links });
    }
    if (entries.length > 1) poseGroups.push(entries);
  }
  if (poseGroups.length) pose = { fadeIn: num(pjPose.FadeInTime, 0.5), groups: poseGroups };

  // ---- userdata3 ----
  /** @type {any[]} */
  const userData = [];
  for (const raw of arr(asObject(readOptionalJson(refs.UserData, 'UserData')).UserData)) {
    const u = asObject(raw);
    if (u.Target !== 'ArtMesh') continue;
    const mi = meshIndex.get(u.Id);
    if (mi !== undefined) userData.push({ mesh: mi, value: text(u.Value) });
  }

  // ---- write chunks ----
  const strs = new StrTable();
  /** @param {string} tag @param {(o: Out) => void} body @param {{ version?: number, required?: boolean }} [opts] */
  const chunk = (tag, body, opts = {}) => {
    const o = new Out();
    body(o);
    return {
      tag,
      version: opts.version ?? 1,
      required: opts.required !== false,
      data: o.bytes(),
    };
  };
  /** @param {Out} o @param {any} c */
  const writeComposite = (o, c) => {
    o.u8(c.blend).u8(c.alphaBlend);
    o.plainU32s(c.maskMesh);
    o.plainU32s(c.maskPart);
    o.bool(c.invert).f32(c.opacity).rgb(c.multiply).rgb(c.screen);
  };
  /** @param {Out} o @param {any} f */
  const writePivot = (o, f) => {
    o.f32(f.x ?? f[0])
      .f32(f.y ?? f[1])
      .f32(f.angle ?? f[2])
      .f32(f.scale ?? f[3]);
  };
  /** @param {Out} o @param {any} g */
  const writeGroup = (o, g) => {
    o.i32(g.part).i32(g.drawOrder);
    writeChannels(o, g.channels);
    o.u8(0);
    o.u32(g.children.length);
    for (const c of g.children) {
      if (c.mesh !== undefined) {
        o.u8(1).u32(c.mesh);
      } else {
        o.u8(0);
        writeGroup(o, c.group);
      }
    }
  };
  /** @param {Out} o @param {any} c */
  const writePoints = (o, c) => {
    o.f32(c.startTime).f32(c.startValue).u32(c.segments.length);
    for (const s of c.segments) {
      o.u8(s.type);
      if (s.type === 1) o.f32(s.c1t).f32(s.c1v).f32(s.c2t).f32(s.c2v);
      o.f32(s.time).f32(s.value);
    }
  };
  const chunks = [];
  chunks.push(
    chunk('CANV', (o) =>
      o
        .f32(p2lCanvas.width)
        .f32(p2lCanvas.height)
        .f32(p2lCanvas.originX)
        .f32(p2lCanvas.originY)
        .f32(p2lCanvas.pixelsPerUnit)
    )
  );
  chunks.push(
    chunk('PARM', (o) => {
      o.u32(fullParams.length);
      for (const p of fullParams) {
        o.sref(p.id, strs).sref(p.name, strs).f32(p.min).f32(p.max).f32(p.def);
        o.u8((p.blend ? 1 : 0) | (p.repeat ? 2 : 0));
      }
    })
  );
  chunks.push(
    chunk('DEFM', (o) => {
      o.u32(deformers.length);
      for (const d of deformers) {
        const isRot = d.kind === 'rot';
        o.u8(isRot ? 1 : 0)
          .sref(d.id, strs)
          .i32(d.parent)
          .i32(d.part);
        const flags =
          (d.visible ? 1 : 0) |
          (d.enabled ? 2 : 0) |
          (isRot && d.flipX ? 4 : 0) |
          (isRot && d.flipY ? 8 : 0) |
          (!isRot && d.bilinear ? 16 : 0);
        o.u8(flags).f32(d.opacity).rgb(d.multiply).rgb(d.screen);
        if (!isRot) {
          o.u32(d.columns).u32(d.rows);
          writeGrid(o, d.lattice, (points) => o.floats(points));
          writeChannels(o, d.channels);
          writeBindings(o, d.shapes, (s) => {
            o.floats(s.points).f32(s.opacity).rgb(s.multiply).rgb(s.screen);
          });
        } else {
          o.f32(d.baseAngle);
          writeGrid(o, d.pivot, (p) => writePivot(o, p));
          writeChannels(o, d.channels);
          writeBindings(o, d.shapes, (s) => {
            writePivot(o, s);
            o.bool(s.flipX).bool(s.flipY).f32(s.opacity).rgb(s.multiply).rgb(s.screen);
          });
        }
      }
    })
  );
  chunks.push(
    chunk('PART', (o) => {
      o.u32(parts.length);
      for (const p of parts) {
        o.sref(p.id, strs).sref(p.name, strs);
        o.u8(p.visible ? 1 : 0)
          .u8(p.groupMode)
          .i32(p.drawOrder);
        o.u32(p.children.length);
        for (const c of p.children) o.u8(c.kind).u32(c.target);
        writeChannels(o, p.channels);
        writeComposite(o, p.composite);
        writeBindings(o, p.shapes, (s) => {
          o.f32(s.drawOrder).f32(s.opacity).rgb(s.multiply).rgb(s.screen);
        });
      }
    })
  );
  chunks.push(
    chunk('MESH', (o) => {
      o.u32(meshes.length);
      for (const m of meshes) {
        o.sref(m.id, strs).sref(m.name, strs).i32(m.parent).u8(m.blend).u8(m.alphaBlend);
        o.plainU32s(m.maskedBy);
        const flags = (m.invertMask ? 1 : 0) | (m.culling ? 2 : 0) | (m.visible ? 4 : 0) | 8;
        o.u8(flags).i32(m.page);
        o.floats(m.positions).floats(m.uvs).indices(m.indices);
        writeGrid(o, m.offsets, (deltas) => o.floats(deltas));
        writeChannels(o, m.channels);
        o.f32(m.drawOrder).f32(m.opacity).rgb(m.multiply).rgb(m.screen);
        writeBindings(o, m.shapes, (s) => {
          o.floats(s.deltas).f32(s.drawOrder).f32(s.opacity).rgb(s.multiply).rgb(s.screen);
        });
      }
    })
  );
  if (glues.length) {
    chunks.push(
      chunk('GLUE', (o) => {
        o.u32(glues.length);
        for (const g of glues) {
          o.sref(g.id, strs).u32(g.meshA).u32(g.meshB).f32(g.intensity);
          o.u32(g.pairs.length);
          for (const p of g.pairs) o.u32(p.a).u32(p.b).f32(p.weightA).f32(p.weightB);
          writeChannels(o, g.channels);
        }
      })
    );
  }
  chunks.push(chunk('DRAW', (o) => writeGroup(o, drawTree)));
  if (textures.length) {
    chunks.push(
      chunk(
        'TEXR',
        (o) => {
          o.u32(textures.length);
          for (const t of textures) o.u8(t.kind).u32(t.width).u32(t.height).byteArray(t.bytes);
        },
        { required: true }
      )
    );
  }
  if (physics.groups.length || physics.fps) {
    chunks.push(
      chunk(
        'PHYS',
        (o) => {
          o.f32(physics.fps).u32(physics.groups.length);
          for (const g of physics.groups) {
            o.sref(g.id, strs).sref(g.name, strs);
            o.u32(g.inputs.length);
            for (const i of g.inputs) {
              o.u32(i.param).f32(i.weight).u8(i.source).bool(i.reflect);
            }
            o.u32(g.outputs.length);
            for (const out of g.outputs) {
              o.u32(out.param)
                .u32(out.vertex)
                .f32(out.scale)
                .f32(out.weight)
                .u8(out.source)
                .bool(out.reflect);
            }
            o.u32(g.segments.length);
            for (const s of g.segments) {
              o.f32(s.length).f32(s.mobility).f32(s.delay).f32(s.acceleration);
            }
            const n = g.normalization;
            o.f32(n.posMin).f32(n.posDef).f32(n.posMax).f32(n.angMin).f32(n.angDef).f32(n.angMax);
          }
        },
        { version: physics.usesY ? 2 : 1 }
      )
    );
  }
  if (clips.length) {
    chunks.push(
      chunk('CLIP', (o) => {
        o.u32(clips.length);
        for (const c of clips) {
          o.sref(c.id, strs).sref(c.name, strs).sref(c.group, strs);
          o.f32(c.duration).f32(c.fps).bool(c.loop).f32(c.fadeIn).f32(c.fadeOut);
          o.u32(c.curves.length);
          for (const cv of c.curves) {
            o.u32(cv.param);
            writePoints(o, cv);
          }
        }
      })
    );
  }
  if (cext.length) {
    chunks.push(
      chunk(
        'CEXT',
        (o) => {
          o.u32(cext.length);
          for (const x of cext) {
            o.u32(x.clip);
            o.u32(x.events.length);
            for (const ev of x.events) o.f32(ev.time).sref(ev.value, strs);
            o.u32(x.targetCurves.length);
            for (const t of x.targetCurves) {
              o.u8(t.target).i32(t.part).f32(t.fadeIn).f32(t.fadeOut);
              writePoints(o, t);
            }
            o.u32(x.fades.length);
            for (const f of x.fades) o.u32(f.curve).f32(f.fadeIn).f32(f.fadeOut);
          }
        },
        { required: false }
      )
    );
  }
  if (roles.length) {
    chunks.push(
      chunk('ROLE', (o) => {
        o.u32(roles.length);
        for (const r of roles) {
          o.sref(r.role, strs);
          o.plainU32s(r.params);
        }
      })
    );
  }
  if (expressions.length) {
    chunks.push(
      chunk(
        'EXPR',
        (o) => {
          o.u32(expressions.length);
          for (const e of expressions) {
            o.sref(e.id, strs).sref(e.name, strs).f32(e.fadeIn).f32(e.fadeOut);
            o.u32(e.params.length);
            for (const p of e.params) o.u32(p.param).u8(p.blend).f32(p.value);
          }
        },
        { required: false }
      )
    );
  }
  if (hitAreas.length) {
    chunks.push(
      chunk(
        'HITA',
        (o) => {
          o.u32(hitAreas.length);
          for (const h of hitAreas) {
            o.sref(h.id, strs).sref(h.name, strs);
            o.plainU32s(h.meshes);
          }
        },
        { required: false }
      )
    );
  }
  if (pose) {
    chunks.push(
      chunk(
        'POSE',
        (o) => {
          o.f32(pose.fadeIn).u32(pose.groups.length);
          for (const g of pose.groups) {
            o.u32(g.length);
            for (const e of g) o.u32(e.part).plainU32s(e.links);
          }
        },
        { required: false }
      )
    );
  }
  if (userData.length) {
    chunks.push(
      chunk(
        'UDAT',
        (o) => {
          o.u32(userData.length);
          for (const u of userData) o.u8(0).u32(u.mesh).sref(u.value, strs);
        },
        { required: false }
      )
    );
  }
  chunks.push(
    chunk(
      'META',
      (o) => {
        const meta = [
          ['generator', GENERATOR],
          ['generator_version', GENERATOR_VERSION],
        ];
        o.u32(meta.length);
        for (const [k, v] of meta) o.sref(k, strs).sref(v, strs);
      },
      { required: false }
    )
  );

  const bytes = buildContainer(chunks, strs);
  report.canvas = p2lCanvas;
  report.counts = {
    parameters: params.length,
    deformers: deformers.length,
    parts: parts.length,
    meshes: meshes.length,
    glues: glues.length,
    textures: textures.length,
    physics: physics.groups.length,
    clips: clips.length,
    expressions: expressions.length,
    roles: roles.length,
    hitAreas: hitAreas.length,
    cext: cext.length,
  };
  return {
    bytes,
    report,
    data: {
      clips,
      expressions,
      roles,
      hitAreas,
      params: fullParams,
      meshes,
      deformers,
      glues,
      cext,
    },
  };
}

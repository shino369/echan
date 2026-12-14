/**
 * A stand-in for the PSD2Live WebAssembly exports, enough for the inventory and the controller
 * tests: a bump allocator over one ArrayBuffer and a rig described by plain arrays.
 *
 * @param {{
 *   clips?: string[], expressions?: string[], hitAreas?: string[],
 *   parameters?: { id: string, min: number, max: number, default: number }[],
 *   canvas?: [number, number], loadError?: string
 * }} rig
 */
export function fakeRuntime(rig = {}) {
  const memory = { buffer: new ArrayBuffer(1 << 16) };
  let top = 8;
  const alloc = (/** @type {number} */ n) => {
    const at = top;
    top += Math.ceil((n + 1) / 8) * 8;
    return at;
  };
  /** @param {string} s */
  const cString = (s) => {
    const bytes = new TextEncoder().encode(s);
    const at = alloc(bytes.length + 1);
    new Uint8Array(memory.buffer, at, bytes.length + 1).set([...bytes, 0]);
    return at;
  };
  const clips = (rig.clips ?? []).map(cString);
  const expressions = (rig.expressions ?? []).map(cString);
  const hitAreas = (rig.hitAreas ?? []).map(cString);
  const parameters = rig.parameters ?? [];
  const parameterIds = parameters.map((p) => cString(p.id));
  const [width, height] = rig.canvas ?? [100, 200];
  /** @type {Record<string, number>} */
  const values = Object.fromEntries(parameters.map((p) => [p.id, p.default]));
  /** @type {any[]} */
  const calls = [];
  const writeF32 = (/** @type {number} */ at, /** @type {number[]} */ xs) =>
    new Float32Array(memory.buffer, at, xs.length).set(xs);

  return {
    calls,
    values,
    exports: {
      memory,
      p2l_alloc: alloc,
      p2l_dealloc: () => {},
      p2l_rig_load: (
        /** @type {number} */ _at,
        /** @type {number} */ _n,
        /** @type {number} */ err
      ) => {
        if (!rig.loadError) return 1;
        const bytes = new TextEncoder().encode(rig.loadError);
        new Uint8Array(memory.buffer, err, bytes.length + 1).set([...bytes, 0]);
        return 0;
      },
      p2l_rig_free: () => {},
      p2l_canvas: (
        /** @type {number} */ _rig,
        /** @type {number} */ w,
        /** @type {number} */ h
      ) => {
        writeF32(w, [width]);
        writeF32(h, [height]);
      },
      p2l_clip_count: () => clips.length,
      p2l_clip_id: (/** @type {number} */ _rig, /** @type {number} */ i) => clips[i],
      p2l_expression_count: () => expressions.length,
      p2l_expression_id: (/** @type {number} */ _rig, /** @type {number} */ i) => expressions[i],
      p2l_hit_area_count: () => hitAreas.length,
      p2l_hit_area_id: (/** @type {number} */ _rig, /** @type {number} */ i) => hitAreas[i],
      p2l_parameter_count: () => parameters.length,
      p2l_parameter_id: (/** @type {number} */ _rig, /** @type {number} */ i) => parameterIds[i],
      p2l_parameter_range: (
        /** @type {number} */ _rig,
        /** @type {number} */ i,
        /** @type {number} */ min,
        /** @type {number} */ max,
        /** @type {number} */ def
      ) => {
        writeF32(min, [parameters[i].min]);
        writeF32(max, [parameters[i].max]);
        writeF32(def, [parameters[i].default]);
      },
    },
  };
}

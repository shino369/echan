// Emma r123's five authored poses from the Lily viewer. One animated
// mouth has 26 boundary vertices followed by 18 interior vertices.
const poses = /** @type {const} */ ([
  // parameter, jaw, width, height, corner lift, rounding
  ['ParamA', 0.9605, 0.99, 1.04, 0.3, 0],
  ['ParamI', 0.2465, 1.15, 0.72, 1.2, 0],
  ['ParamU', 0.4845, 0.78, 0.58, 0, 0.97],
  ['ParamE', 0.5525, 1.11, 0.84, 1.1, 0],
  ['ParamO', 0.7905, 0.88, 0.91, 0, 0.9],
]);

/** @typedef {import('./mixer.js').Speech} Speech */

/** Drive the same targets as holding the viewer's vowel buttons.
 * The input volume is already smoothed. Fade between the selected shapes
 * in 43 ms, and attenuate weak or quiet sounds instead of latching them.
 * @param {Speech} speech @param {number} dt @param {Speech|null} previous
 * @returns {Speech} */
export function emmaSpeech(speech, dt, previous) {
  const { open, vowels } = speech;
  if (!vowels || !poses.every(([id]) => Number.isFinite(vowels[id]))) return speech;
  let peak = 0,
    winner = '';
  for (const [id] of poses) {
    if (vowels[id] > peak) {
      peak = vowels[id];
      winner = id;
    }
  }
  const strength = Math.min(1, peak / 0.42, open / 0.12);
  const blend = 1 - Math.exp(-dt / 0.043);
  const weights = { ...vowels };
  let jaw = 0.35;
  for (const [id, target] of poses) {
    const from = previous?.vowels?.[id] ?? 0;
    const to = id === winner ? strength : 0;
    const next = from + (to - from) * blend;
    weights[id] = Math.abs(next - to) < 1e-7 ? to : next;
    jaw += weights[id] * (target - 0.35);
  }
  // A vowel can expose the open drawing even with the jaw shut. Its
  // corner folds below .066, including during the mixer's speech fade.
  const level = Math.min(1, open / 0.85) * jaw;
  const minOpen = 0.07;
  return { open: level < minOpen ? 0 : level, vowels: weights, minOpen };
}

/** Project the evaluated mouth into its unrolled axes. The player rebuilds
 * the vertex buffer on every update, so this runs exactly once after posing.
 * @param {Float32Array} pts @param {number} roll radians
 * @param {Record<string,number>} weights @param {number} fade
 * @param {ReadonlyMap<string, {out:{weight:number}}>} [direct] */
export function shapeEmmaMouth(pts, roll, weights, fade, direct) {
  let sx = 1,
    sy = 1,
    lift = 0,
    round = 0;
  // Direct overrides blend out only the speech contribution they cover.
  const jaw = fade * (1 - (direct?.get('ParamMouthOpenY')?.out.weight ?? 0));
  for (const [id, , x, y, curve, radius] of poses) {
    const w = (weights[id] ?? 0) * jaw * (1 - (direct?.get(id)?.out.weight ?? 0));
    sx += (x - 1) * w;
    sy += (y - 1) * w;
    lift += curve * w;
    round += radius * w;
  }
  const c = Math.cos(roll),
    s = Math.sin(roll);
  let l = Infinity,
    t = Infinity,
    r = -Infinity,
    b = -Infinity;
  for (let j = 0; j < pts.length; j += 2) {
    const x = pts[j] * c + pts[j + 1] * s,
      y = pts[j + 1] * c - pts[j] * s;
    l = Math.min(l, x);
    r = Math.max(r, x);
    t = Math.min(t, y);
    b = Math.max(b, y);
  }
  if (!(r > l && b > t)) return;
  const cx = (l + r) / 2,
    cy = (t + b) / 2;
  for (let j = 0; j < pts.length; j += 2) {
    const dx = pts[j] * c + pts[j + 1] * s - cx,
      dy = pts[j + 1] * c - pts[j] * s - cy;
    const u = (2 * dx) / (r - l),
      v = (2 * dy) / (b - t);
    const k = j < 26 * 2 ? 1 + round * (1 / Math.max(0.5, Math.hypot(u, v)) - 1) : 1;
    const x = cx + dx * sx * k,
      y = cy + dy * sy * k + lift * (0.36 - u * u);
    pts[j] = x * c - y * s;
    pts[j + 1] = x * s + y * c;
  }
}

/** Only the matching three-outfit rig uses this mouth layout.
 * @param {any} player @param {import('./motions.js').Rig} rig */
export function emmaMouthIndex(player, rig) {
  if (
    !['emma_B3_Lily', 'emma_C1_Nightfall', 'emma_D6_Nidone'].every((id) =>
      rig.expressions.includes(id)
    )
  )
    return -1;
  const index = player.meshIds?.indexOf('ArtMeshMouthOpen') ?? -1;
  const mesh = player.meshes?.[index];
  if (
    mesh?.vertices !== 44 ||
    mesh.indices?.length !== 180 ||
    typeof player.meshVertices !== 'function'
  )
    return -1;
  return index;
}

// Keyframe tracks for the direct level: [time, value, easing?] keys, sampled per frame.

export const EASINGS = /** @type {const} */ (['linear', 'easeIn', 'easeOut', 'easeInOut', 'step']);

/** @typedef {typeof EASINGS[number]} Easing */
/** @typedef {[number, number, string?]} Key */

/**
 * @param {string} name one of EASINGS
 * @param {number} t progress, clamped to 0..1
 */
export function ease(name, t) {
  const x = Math.min(1, Math.max(0, t));
  switch (name) {
    case 'easeIn':
      return x * x;
    case 'easeOut':
      return 1 - (1 - x) * (1 - x);
    case 'easeInOut':
      return x < 0.5 ? 2 * x * x : 1 - 2 * (1 - x) * (1 - x);
    case 'step':
      return x < 1 ? 0 : 1;
    default:
      return x;
  }
}

/**
 * The value of [track] at time [t]; keys are sorted by time. The easing on a key shapes the
 * segment that ends at it.
 * @param {Key[]} track
 * @param {number} t
 */
export function sampleTrack(track, t) {
  if (t <= track[0][0]) return track[0][1];
  for (let i = 1; i < track.length; i++) {
    const [t1, v1, easing = 'easeInOut'] = track[i];
    if (t <= t1) {
      const [t0, v0] = track[i - 1];
      return v0 + (v1 - v0) * ease(easing, (t - t0) / (t1 - t0));
    }
  }
  return track[track.length - 1][1];
}

/** @param {Record<string, Key[]>} tracks */
export function timelineDuration(tracks) {
  let end = 0;
  for (const track of Object.values(tracks)) end = Math.max(end, track[track.length - 1][0]);
  return end;
}

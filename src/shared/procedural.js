// Procedural motion ported from the E-chan v2.2 viewer (live2d-from-image template): breathing,
// the body following the head with a lag, and the knees bending when she looks down.

/** Body share of the head turn, on top of the runtime's own BodyAngleX = 0.12 x AngleX. */
export const BODY_SHARE = { X: 0.28, Y: 0.3, Z: 0.33 };
export const BODY_LAG = 0.18;
const BREATH_PERIOD = 4.8;

/** ParamBreath at [t] seconds. The runtime BREATH behavior also rolls the head, so it stays off. */
export function breathValue(/** @type {number} */ t) {
  return 0.5 - 0.5 * Math.cos((2 * Math.PI * t) / BREATH_PERIOD);
}

/**
 * ParamKnee from head pitch and torso pitch (degrees): a smoothstep from 4 to 19 degrees down.
 * @param {number} pitch ParamAngleY
 * @param {number} bodyPitch ParamBodyAngleY
 */
export function kneeFromPose(pitch, bodyPitch) {
  const down = Math.min(-pitch, -bodyPitch / 0.3);
  const f = Math.min(1, Math.max(0, (down - 4) / 15));
  return 0.86 * f * f * (3 - 2 * f);
}

export class BodyFollow {
  body = { X: 0, Y: 0, Z: 0 };

  /**
   * @param {number} dt
   * @param {{ X: number, Y: number, Z: number }} head current ParamAngleX/Y/Z
   * @returns {Record<string, number>} base values for the body angles and the knee
   */
  step(dt, head) {
    const k = 1 - Math.exp(-dt / BODY_LAG);
    for (const axis of /** @type {const} */ (['X', 'Y', 'Z'])) {
      this.body[axis] += (head[axis] * BODY_SHARE[axis] - this.body[axis]) * k;
    }
    return {
      ParamBodyAngleX: this.body.X,
      ParamBodyAngleY: this.body.Y,
      ParamBodyAngleZ: this.body.Z,
      ParamKnee: kneeFromPose(head.Y, this.body.Y),
    };
  }
}

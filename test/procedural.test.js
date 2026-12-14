import { describe, expect, it } from 'vitest';
import { BODY_SHARE, BodyFollow, breathValue, kneeFromPose } from '../src/shared/procedural.js';

describe('breathValue', () => {
  it('cycles every 4.8 s between 0 and 1', () => {
    expect(breathValue(0)).toBeCloseTo(0);
    expect(breathValue(2.4)).toBeCloseTo(1);
    expect(breathValue(4.8)).toBeCloseTo(0);
  });
});

describe('kneeFromPose', () => {
  it('bends only when head and torso both point down past 4 degrees', () => {
    expect(kneeFromPose(0, 0)).toBe(0);
    expect(kneeFromPose(-4, -1.2)).toBe(0);
    expect(kneeFromPose(-19, -6)).toBeCloseTo(0.86);
    expect(kneeFromPose(-11.5, -3.45)).toBeCloseTo(0.43);
    expect(kneeFromPose(-19, 0)).toBe(0);
    expect(kneeFromPose(0, -6)).toBe(0);
  });
});

describe('BodyFollow', () => {
  it('follows the head with a lag and drives the knee', () => {
    const body = new BodyFollow();
    let out = body.step(0, { X: 20, Y: -20, Z: 10 });
    expect(out.ParamBodyAngleX).toBe(0);
    for (let i = 0; i < 120; i++) out = body.step(1 / 60, { X: 20, Y: -20, Z: 10 });
    expect(out.ParamBodyAngleX).toBeCloseTo(20 * BODY_SHARE.X, 1);
    expect(out.ParamBodyAngleY).toBeCloseTo(-20 * BODY_SHARE.Y, 1);
    expect(out.ParamBodyAngleZ).toBeCloseTo(10 * BODY_SHARE.Z, 1);
    expect(out.ParamKnee).toBeGreaterThan(0.5);
  });
});

import { describe, expect, it } from 'vitest';
import { emmaMouthIndex, emmaSpeech, shapeEmmaMouth } from '../src/shared/emma-vowels.js';
import { RIG } from './support.js';

const ids = [...'AIUEO'].map((v) => 'Param' + v);
const input = (vowel = 'A', open = 1) => ({
  open,
  vowels: Object.fromEntries(ids.map((id) => [id, Number(id === 'Param' + vowel)])),
});
const rig = { ...RIG, expressions: ['emma_B3_Lily', 'emma_C1_Nightfall', 'emma_D6_Nidone'] };
// Triangulate a 26-point ring, then subdivide 17 of the triangles.
const indices = new Uint16Array(
  Array.from({ length: 26 }, (_, i) => {
    const j = (i + 1) % 26,
      k = 27 + i;
    return i < 17 ? [i, j, k, j, 26, k, 26, i, k] : [i, j, 26];
  }).flat()
);
const player = {
  meshIds: ['ArtMeshMouthOpen'],
  meshes: [{ vertices: 44, indices }],
  meshVertices: () => new Float32Array(88),
};

describe('Emma r123 vowel poses', () => {
  it('requires both the outfit markers and the matching open-mouth mesh', () => {
    expect(emmaMouthIndex(player, rig)).toBe(0);
    expect(emmaMouthIndex(player, RIG)).toBe(-1);
    expect(emmaMouthIndex({}, rig)).toBe(-1);
    expect(emmaMouthIndex({ ...player, meshVertices: undefined }, rig)).toBe(-1);
    expect(emmaMouthIndex({ ...player, meshes: [{ vertices: 44 }] }, rig)).toBe(-1);
    const reordered = indices.map((i) => (i === 0 ? 27 : i === 27 ? 0 : i));
    for (const bad of [reordered, new Uint16Array(180)]) {
      expect(emmaMouthIndex({ ...player, meshes: [{ vertices: 44, indices: bad }] }, rig)).toBe(-1);
    }
  });

  it.each([
    ['A', 0.9605, 0.99, 1.04, 0.3, 0],
    ['I', 0.2465, 1.15, 0.72, 1.2, 0],
    ['U', 0.4845, 0.78, 0.58, 0, 0.97],
    ['E', 0.5525, 1.11, 0.84, 1.1, 0],
    ['O', 0.7905, 0.88, 0.91, 0, 0.9],
  ])('reaches the demo jaw and contour for held %s', (id, jaw, width, height, lift, rounding) => {
    const speech = emmaSpeech(input(id), 1, null);
    expect(speech.open).toBeCloseTo(jaw, 7);
    expect(speech.vowels).toEqual(input(id).vowels);
    const points = player.meshVertices();
    points.set([-10, 0, 10, 0, 0, -5, 0, 5, 10, 5]);
    points.set([5, 0], 52);
    shapeEmmaMouth(points, 0, speech.vowels ?? {}, 1);
    expect(points[2]).toBeCloseTo(10 * width);
    expect(points[7] - points[5]).toBeCloseTo(10 * height);
    expect((points[7] + points[5]) / 2 - points[3]).toBeCloseTo(lift);
    expect(points[8]).toBeCloseTo(10 * width * (1 + rounding * (Math.SQRT1_2 - 1)));
    expect(points[52]).toBeCloseTo(5 * width);
  });

  it('interpolates between vowels at the same speed across frame rates and closes at low volume', () => {
    const a = emmaSpeech(input(), 1, null);
    const i = input('I');
    const half = emmaSpeech(i, 1 / 60, a);
    expect(half.open).toBeGreaterThan(0.2465);
    expect(half.open).toBeLessThan(a.open);
    expect(emmaSpeech(i, 1 / 60, half).open).toBeCloseTo(emmaSpeech(i, 1 / 30, a).open, 7);
    expect(emmaSpeech(input('I', 0.2), 1, a).open).toBe(0);
    expect(emmaSpeech(input('U', 0), 1, a).open).toBe(0);
    expect(emmaSpeech({ open: 0.5 }, 1, null)).toEqual({ open: 0.5 });
    const partial = { open: 0.4, vowels: { ParamA: 0.8 } };
    expect(emmaSpeech(partial, 1, null)).toBe(partial);
  });

  it('limits rounding when the rim would cross an interior vertex', () => {
    const points = player.meshVertices();
    points.set([-1, -1, 1, -1, 1, 1, -1, 1]);
    points.set([0, -0.9], 52);
    shapeEmmaMouth(points, 0, input('U').vowels, 1, undefined, [0, 1, 26]);
    expect(points[1]).toBeLessThan(points[53]);
    expect(points[1]).toBeGreaterThan(-1);
  });

  it('fades just the affected contour when direct overrides blend in', () => {
    const { vowels } = input('U');
    const width = (id = '', weight = 0) => {
      const points = new Float32Array([-5, 0, 0, 3, 5, 0, 0, -3]);
      shapeEmmaMouth(points, 0, vowels, 1, new Map([[id, { out: { weight } }]]));
      return points[4] - points[0];
    };
    expect(width('ParamA', 1)).toBe(width());
    expect(width('ParamU', 1)).toBeCloseTo(10);
    expect(width('ParamU', 0.5)).toBeCloseTo((width() + 10) / 2);
    expect(width('ParamMouthOpenY', 0.5)).toBeCloseTo((width() + 10) / 2);
  });

  it('follows head roll in local axes and leaves a released or collapsed mouth alone', () => {
    const { vowels } = input('I');
    const flat = new Float32Array([-5, 0, 0, 3, 5, 0]);
    const turned = new Float32Array([0, -5, -3, 0, 0, 5]);
    const copy = flat.slice();
    shapeEmmaMouth(copy, 0, vowels, 0);
    expect(copy).toEqual(flat);
    shapeEmmaMouth(flat, 0, vowels, 1);
    shapeEmmaMouth(turned, Math.PI / 2, vowels, 1);
    for (let j = 0; j < flat.length; j += 2) {
      expect(turned[j]).toBeCloseTo(-flat[j + 1]);
      expect(turned[j + 1]).toBeCloseTo(flat[j]);
    }
    const collapsed = new Float32Array(88);
    shapeEmmaMouth(collapsed, 0, {}, 1);
    expect(collapsed).toEqual(new Float32Array(88));
  });
});

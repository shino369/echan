import { describe, expect, test } from 'vitest';
import { artBounds, fitView, needsFraming, faceOrigin } from '../src/shared/framing.js';
import { gazeFromCursor } from '../src/shared/geometry.js';

const emma = { width: 2048, height: 2560 };
const rest = { left: 398, top: 164, right: 1796, bottom: 2430 };
const stage = { width: 624, height: 855 };
const echan = { width: 1530, height: 2720 };

describe('desktop framing', () => {
  test('keeps gaze responsive when a 4x stage extends above a short screen', () => {
    const bounds = { x: 0, y: -2000, width: 1920, height: 3040 };
    const viewport = { x: 0, y: 410, width: 1920, height: 2630 };
    const visible = { x: 0, y: 1590, width: 1920, height: 1040 };
    const display = { x: 0, y: 0, width: 1920, height: 1080 };
    const origin = faceOrigin(emma, viewport, rest, visible);
    const headY = bounds.y + origin.y * bounds.height;
    expect(headY).toBeGreaterThan(120);
    expect(headY).toBeLessThan(260);
    expect(gazeFromCursor({ x: 960, y: 20 }, bounds, display, origin)[1]).toBeGreaterThan(0);
    expect(gazeFromCursor({ x: 960, y: 340 }, bounds, display, origin)[1]).toBeLessThan(0);
  });
  test('protects the wing in a previously transparent off-screen margin without reducing height', () => {
    const v = fitView(emma, stage, rest, rest, { x: 100, y: 0, width: 524, height: 855 });
    const k = (v.zoom * stage.width) / emma.width;
    expect(v.zoom).toBeCloseTo(fitView(emma, stage, rest, rest).zoom);
    expect(312 + v.x + (rest.left - 1024) * k).toBeGreaterThan(101);
    expect(312 + v.x + (rest.right - 1024) * k).toBeLessThan(623);
  });

  test('fits motion to a smaller visible rectangle and tolerates an off-screen frame', () => {
    const area = { x: 40, y: 155, width: 434, height: 580 };
    const v = fitView(emma, stage, rest, rest, area);
    const k = (v.zoom * stage.width) / emma.width;
    expect(427.5 + v.y + (rest.top - 1280) * k).toBeGreaterThan(155);
    expect(427.5 + v.y + (rest.bottom - 1280) * k).toBeLessThan(735);
    expect(312 + v.x + (rest.left - 1024) * k).toBeGreaterThan(40);
    expect(312 + v.x + (rest.right - 1024) * k).toBeLessThan(474);
    expect(fitView(emma, stage, rest, rest, { ...area, width: 0 })).toEqual(
      fitView(emma, stage, rest, rest)
    );
  });
  test('ignores transparent meshes and falls back if there is no usable art', () => {
    const player = {
      meshes: [{}, {}],
      rig: 1,
      rt: { p2l_mesh_opacity: (_rig = 1, i = 0) => i },
      meshVertices: (i = 0) => (i === 0 ? [0, 0, 2048, 2560] : [398, 2430, 1796, 164]),
    };
    expect(artBounds(player)).toEqual(rest);
    expect(artBounds({ ...player, meshes: [] })).toBeNull();
    expect(artBounds({ ...player, meshVertices: () => [Infinity, 0, 0, 1] })).toBeNull();
    expect(artBounds({})).toBeNull();
  });
  test('preserves the original stage when the art already fills it', () => {
    expect(needsFraming(echan, { left: 100, top: 37, right: 1452, bottom: 2684 })).toBe(false);
    expect(needsFraming(emma, rest)).toBe(true);
    expect(
      needsFraming({ width: 1000, height: 2000 }, { left: 10, top: 400, right: 980, bottom: 1700 })
    ).toBe(true);
  });
  test('matches the reference height at different UI scales without following breathing', () => {
    for (const ratio of [0.5, 1, 2]) {
      const viewport = { width: stage.width * ratio, height: stage.height * ratio };
      const view = fitView(emma, viewport, rest, rest);
      const k = view.zoom * Math.min(viewport.width / emma.width, viewport.height / emma.height);
      expect(((rest.bottom - rest.top) * k) / ratio).toBeCloseTo(804, -1);
      expect(fitView(emma, viewport, rest, { ...rest, top: 155, right: 1801 })).toEqual(view);
      expect(view.x / ratio).toBeCloseTo(-26, 0);
    }
  });
  test('keeps even the extreme wing and tail poses inside the stage', () => {
    for (const pose of [
      { left: 179, top: 66, right: 2029, bottom: 2501 },
      { ...rest, right: 2100 },
      { ...rest, left: 0, top: -40 },
      { ...rest, bottom: 2610 },
    ]) {
      const v = fitView(emma, stage, rest, pose);
      const k = v.zoom * Math.min(stage.width / emma.width, stage.height / emma.height);
      const x = stage.width / 2 + v.x - (emma.width * k) / 2;
      const y = stage.height / 2 + v.y - (emma.height * k) / 2;
      expect(x + pose.left * k).toBeGreaterThan(1);
      expect(x + pose.right * k).toBeLessThan(stage.width - 1);
      expect(y + pose.top * k).toBeGreaterThan(1);
      expect(y + pose.bottom * k).toBeLessThan(stage.height - 1);
    }
  });
});

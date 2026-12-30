import { describe, expect, it, test } from 'vitest';
import {
  BASE,
  avatarArea,
  clampScale,
  gazeFromCursor,
  placeBubble,
  placeWindow,
  resizeAnchored,
  visibleArea,
  windowSize,
} from '../src/shared/geometry.js';

const primary = { x: 0, y: 25, width: 1512, height: 957 };

describe('windowSize and clampScale', () => {
  it('scales the base window and keeps the scale in 0.5..4 steps of 0.1', () => {
    expect(windowSize(1)).toEqual({ width: BASE.width, height: BASE.height });
    expect(windowSize(0.5)).toEqual({ width: 240, height: 380 });
    expect(windowSize(4)).toEqual({ width: 1920, height: 3040 });
    expect(clampScale(0.3)).toBe(0.5);
    expect(clampScale(2.5)).toBe(2.5);
    expect(clampScale(4)).toBe(4);
    expect(clampScale(4.5)).toBe(4);
    expect(clampScale(1.04)).toBe(1);
    expect(clampScale(Number.NaN)).toBe(1);
  });
});

describe('placeWindow', () => {
  it('defaults to the bottom right of the primary work area', () => {
    expect(placeWindow(undefined, [primary], primary, 1)).toEqual({
      x: 1512 - BASE.width - 16,
      y: 25 + 957 - BASE.height,
      width: BASE.width,
      height: BASE.height,
    });
  });

  it('restores a saved position that is still on a display', () => {
    expect(placeWindow({ x: 100, y: 100 }, [primary], primary, 1)).toMatchObject({
      x: 100,
      y: 100,
    });
  });

  it('restores a saved 4x position on a display shorter or narrower than the window', () => {
    const hd = { x: -1920, y: 0, width: 1920, height: 1040 };
    const vertical = { x: -1440, y: 118, width: 1440, height: 2512 };
    // Bottom-anchored at 4x on 1080p: midpoint y = -480 is above workArea.y = 0, yet the window
    // fills the display vertically.
    expect(placeWindow({ x: -1920, y: -2000 }, [primary, hd], primary, 4)).toEqual({
      x: -1920,
      y: -2000,
      width: 1920,
      height: 3040,
    });
    // Full-screen on a 1440x2512 portrait display: window is wider and taller than workArea.
    expect(placeWindow({ x: -1920, y: -410 }, [primary, vertical], primary, 4)).toEqual({
      x: -1920,
      y: -410,
      width: 1920,
      height: 3040,
    });
  });

  it('resets a position that left every display', () => {
    expect(placeWindow({ x: 5000, y: 100 }, [primary], primary, 1).x).toBe(1512 - BASE.width - 16);
    // Barely grazing the right edge (< half the window visible) also resets.
    expect(placeWindow({ x: 1480, y: 100 }, [primary], primary, 1).x).toBe(1512 - BASE.width - 16);
    // Only the transparent top bubble margin (480 px at 4x) is on screen; the avatar is off screen.
    const small = { x: 0, y: 0, width: 1280, height: 696 };
    expect(placeWindow({ x: 0, y: 300 }, [small], small, 4)).toEqual({
      x: 1280 - BASE.width * 4 - 16,
      y: 696 - BASE.height * 4,
      width: BASE.width * 4,
      height: BASE.height * 4,
    });
    // Only the transparent left bubble margin (480 px at 4x) is on screen.
    const narrow = { x: 0, y: 0, width: 640, height: 1080 };
    expect(placeWindow({ x: 200, y: 0 }, [narrow], narrow, 4).x).toBe(640 - BASE.width * 4 - 16);
  });
});

describe('resizeAnchored', () => {
  it('keeps the bottom-right corner in place', () => {
    const b = resizeAnchored({ x: 1000, y: 200, width: 480, height: 760 }, 0.5);
    expect(b).toEqual({ x: 1240, y: 580, width: 240, height: 380 });
  });
});

describe('visibleArea', () => {
  test('keeps the same framing across a monitor seam', () => {
    const displays = [
      { x: 0, y: 0, width: 1920, height: 1040 },
      { x: 1920, y: 0, width: 1920, height: 1040 },
    ];
    for (const x of [1679, 1681]) {
      expect(avatarArea({ x, y: 100, width: 480, height: 760 }, displays)).toEqual({
        x: 0,
        y: 0,
        width: 480,
        height: 760,
      });
    }
  });
  test('spans stacked displays but never includes gaps or uncovered corners', () => {
    const bounds = { x: 0, y: 0, width: 500, height: 800 };
    const top = { x: 0, y: 0, width: 500, height: 400 };
    const bottom = { x: 50, y: 400, width: 450, height: 400 };
    expect(avatarArea(bounds, [bottom, top])).toEqual({ x: 50, y: 0, width: 450, height: 800 });
    expect(avatarArea(bounds, [top, { ...bottom, y: 410 }])).toEqual(top);
    expect(avatarArea(bounds, [top])).toEqual(top);
  });
  const workArea = { x: 0, y: 0, width: 2560, height: 1392 };

  it('is the whole window when it is fully on screen', () => {
    expect(visibleArea({ x: 100, y: 100, width: 480, height: 760 }, workArea)).toEqual({
      x: 0,
      y: 0,
      width: 480,
      height: 760,
    });
  });

  it('trims the parts of the window beyond the screen edges', () => {
    expect(visibleArea({ x: -120, y: -80, width: 480, height: 760 }, workArea)).toEqual({
      x: 120,
      y: 80,
      width: 360,
      height: 680,
    });
    expect(visibleArea({ x: 2200, y: 700, width: 480, height: 760 }, workArea)).toEqual({
      x: 0,
      y: 0,
      width: 360,
      height: 692,
    });
  });

  it('is empty when the window is off screen', () => {
    expect(visibleArea({ x: 3000, y: 100, width: 480, height: 760 }, workArea)).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 760,
    });
  });
});

describe('placeBubble', () => {
  const full = { x: 0, y: 0, width: 480, height: 760 };
  const base = {
    area: full,
    viewportWidth: 480,
    tailX: 284,
    minTail: 8,
    maxTail: 292,
    margin: 9.6,
  };

  it('keeps the preferred spot when the box fits', () => {
    expect(placeBubble({ ...base, width: 300, preferredTail: 250 })).toEqual({
      left: 34,
      tail: 250,
    });
  });

  it('slides right when the left screen edge clips the box', () => {
    const placed = placeBubble({
      ...base,
      width: 330,
      area: { x: 120, y: 0, width: 360, height: 760 },
      preferredTail: 250,
    });
    expect(placed.left).toBeCloseTo(129.6);
    expect(placed.tail).toBeCloseTo(154.4);
  });

  it('slides left when the right screen edge clips the box', () => {
    const placed = placeBubble({
      ...base,
      width: 330,
      area: { x: 0, y: 0, width: 360, height: 760 },
      preferredTail: 250,
    });
    expect(placed.left).toBeCloseTo(20.4);
    expect(placed.tail).toBeCloseTo(263.6);
  });

  it('keeps the tail inside the box', () => {
    expect(
      placeBubble({ ...base, width: 60, preferredTail: -10, minTail: 8, maxTail: 52 })
    ).toEqual({ left: 276, tail: 8 });
    expect(
      placeBubble({ ...base, width: 60, preferredTail: 200, minTail: 8, maxTail: 52 })
    ).toEqual({ left: 232, tail: 52 });
  });
});

describe('gazeFromCursor', () => {
  const bounds = { x: 1000, y: 200, width: 480, height: 760 };

  it('uses the loaded model’s horizontal gaze origin', () => {
    const head = { x: bounds.x + bounds.width * 0.46, y: bounds.y + bounds.height * 0.31 };
    expect(gazeFromCursor(head, bounds, primary, { x: 0.46, y: 0.31 })).toEqual([0, 0]);
  });

  it('is zero with the cursor on her face and points toward it elsewhere', () => {
    const head = { x: bounds.x + bounds.width * 0.625, y: bounds.y + bounds.height * 0.31 };
    expect(gazeFromCursor(head, bounds, primary)).toEqual([0, 0]);
    const [x, y] = gazeFromCursor({ x: 0, y: 25 }, bounds, primary);
    expect(x).toBeLessThan(-0.9);
    expect(y).toBeGreaterThan(0);
    const [rx, ry] = gazeFromCursor({ x: 1512, y: 982 }, bounds, primary);
    expect(rx).toBeGreaterThan(0);
    expect(ry).toBeLessThan(0);
  });

  it('stays within -1..1', () => {
    const [x, y] = gazeFromCursor({ x: -99999, y: 99999 }, bounds, primary);
    expect(x).toBe(-1);
    expect(y).toBe(-1);
  });
});

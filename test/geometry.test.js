import { describe, expect, it } from 'vitest';
import {
  BASE,
  clampScale,
  gazeFromCursor,
  placeWindow,
  resizeAnchored,
  windowSize,
} from '../src/shared/geometry.js';

const primary = { x: 0, y: 25, width: 1512, height: 957 };

describe('windowSize and clampScale', () => {
  it('scales the base window and keeps the scale in 0.5..2 steps of 0.1', () => {
    expect(windowSize(1)).toEqual({ width: BASE.width, height: BASE.height });
    expect(windowSize(0.5)).toEqual({ width: 240, height: 380 });
    expect(clampScale(0.3)).toBe(0.5);
    expect(clampScale(2.5)).toBe(2);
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

  it('resets a position that left every display', () => {
    expect(placeWindow({ x: 5000, y: 100 }, [primary], primary, 1).x).toBe(1512 - BASE.width - 16);
  });
});

describe('resizeAnchored', () => {
  it('keeps the bottom-right corner in place', () => {
    const b = resizeAnchored({ x: 1000, y: 200, width: 480, height: 760 }, 0.5);
    expect(b).toEqual({ x: 1240, y: 580, width: 240, height: 380 });
  });
});

describe('gazeFromCursor', () => {
  const bounds = { x: 1000, y: 200, width: 480, height: 760 };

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

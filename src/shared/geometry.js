// Window size, placement, and the cursor-to-gaze mapping for the main process.

/** The window at scale 1: a 360 x 640 avatar area at the bottom right plus room for the bubble. */
export const BASE = { width: 480, height: 760, margin: 16 };
/** Where her face is inside the window, as fractions of its width and height. */
const HEAD = { x: 0.625, y: 0.31 };

/**
 * @typedef {{ x: number, y: number, width: number, height: number }} Rect
 * @typedef {{ x: number, y: number }} Point
 */

/** @param {number} scale */
export function clampScale(scale) {
  if (!Number.isFinite(scale)) return 1;
  return Math.round(Math.min(2, Math.max(0.5, scale)) * 10) / 10;
}

/** @param {number} scale */
export function windowSize(scale) {
  return { width: Math.round(BASE.width * scale), height: Math.round(BASE.height * scale) };
}

/** @param {Rect} r @param {Point} p */
const contains = (r, p) => p.x >= r.x && p.y >= r.y && p.x < r.x + r.width && p.y < r.y + r.height;

/**
 * The window bounds: the saved position when its middle is still on a display, else the bottom
 * right of the primary work area.
 * @param {Point | undefined} saved
 * @param {Rect[]} workAreas
 * @param {Rect} primary
 * @param {number} scale
 * @returns {Rect}
 */
export function placeWindow(saved, workAreas, primary, scale) {
  const size = windowSize(scale);
  if (saved) {
    const middle = { x: saved.x + size.width / 2, y: saved.y + size.height / 2 };
    if (workAreas.some((r) => contains(r, middle))) return { x: saved.x, y: saved.y, ...size };
  }
  return {
    x: primary.x + primary.width - size.width - BASE.margin,
    y: primary.y + primary.height - size.height,
    ...size,
  };
}

/** New bounds at [scale] with the bottom-right corner fixed. @param {Rect} bounds @param {number} scale */
export function resizeAnchored(bounds, scale) {
  const size = windowSize(scale);
  return {
    x: bounds.x + bounds.width - size.width,
    y: bounds.y + bounds.height - size.height,
    ...size,
  };
}

/**
 * The part of the window at [bounds] that is still on its display's [workArea], in window CSS px.
 * @param {Rect} bounds
 * @param {Rect} workArea
 * @returns {Rect}
 */
export function visibleArea(bounds, workArea) {
  const x = Math.min(bounds.width, Math.max(0, workArea.x - bounds.x));
  const y = Math.min(bounds.height, Math.max(0, workArea.y - bounds.y));
  const right = Math.max(x, Math.min(bounds.width, workArea.x + workArea.width - bounds.x));
  const bottom = Math.max(y, Math.min(bounds.height, workArea.y + workArea.height - bounds.y));
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * Where to put the dialogue box so it stays inside the visible part [area] of the window:
 * normally it grows left from the tail at [tailX], but slides right (or left) when that would
 * cross a screen edge. The tail is kept [minTail]..[maxTail] px from the box's left edge.
 * @param {{
 *   width: number, area: Rect, viewportWidth: number, tailX: number, preferredTail: number,
 *   minTail: number, maxTail: number, margin: number
 * }} options
 * @returns {{ left: number, tail: number }} box left and tail centre, from the window's left
 */
export function placeBubble({
  width,
  area,
  viewportWidth,
  tailX,
  preferredTail,
  minTail,
  maxTail,
  margin,
}) {
  const leftBound = area.x > 0 ? area.x + margin : 0;
  const rightBound =
    area.x + area.width < viewportWidth ? area.x + area.width - margin : viewportWidth;
  const tail = Math.min(maxTail, Math.max(minTail, preferredTail));
  const maxLeft = Math.max(leftBound, rightBound - width);
  const left = Math.min(maxLeft, Math.max(leftBound, tailX - tail));
  return { left, tail: Math.min(maxTail, Math.max(minTail, tailX - left)) };
}

/**
 * Where she should look, -1..1 per axis (x right, y up), for the cursor at [cursor] on a display
 * of [display] size: the offset from her face over half the display.
 * @param {Point} cursor
 * @param {Rect} bounds the window
 * @param {Rect} display
 * @returns {[number, number]}
 */
export function gazeFromCursor(cursor, bounds, display) {
  const head = { x: bounds.x + bounds.width * HEAD.x, y: bounds.y + bounds.height * HEAD.y };
  const clamp = (/** @type {number} */ v) =>
    Math.round(Math.min(1, Math.max(-1, v)) * 1000) / 1000 || 0;
  return [
    clamp((cursor.x - head.x) / (display.width / 2)),
    clamp((head.y - cursor.y) / (display.height / 2)),
  ];
}

// Window size, placement, and the cursor-to-gaze mapping for the main process.

/** The window at scale 1: a 360 x 640 avatar area at the bottom right plus room for the bubble. */
export const BASE = { width: 480, height: 760, margin: 16 };
/** The #stage avatar area inside BASE (bottom-right, matching style.css 75vw x 84.21vh). */
const STAGE = { width: 360, height: 640 };
/** Where her face is inside the window, as fractions of its width and height. */
const HEAD = { x: 0.625, y: 0.31 };

/**
 * @typedef {{ x: number, y: number, width: number, height: number }} Rect
 * @typedef {{ x: number, y: number }} Point
 */

/** @param {number} scale */
export function clampScale(scale) {
  if (!Number.isFinite(scale)) return 1;
  return Math.round(Math.min(4, Math.max(0.5, scale)) * 10) / 10;
}

/** @param {number} scale */
export function windowSize(scale) {
  return { width: Math.round(BASE.width * scale), height: Math.round(BASE.height * scale) };
}

/**
 * True when enough of the avatar area (#stage, bottom-right of [bounds]) overlaps [workArea] to
 * keep a saved position on that display — at least half of the smaller of the avatar area and
 * display along each axis, ignoring the transparent bubble margin above and left of her.
 * @param {Rect} bounds
 * @param {Rect} workArea
 */
function isVisibleOn(bounds, workArea) {
  const width = bounds.width * (STAGE.width / BASE.width);
  const height = bounds.height * (STAGE.height / BASE.height);
  const stage = {
    x: bounds.x + bounds.width - width,
    y: bounds.y + bounds.height - height,
    width,
    height,
  };
  const area = visibleArea(stage, workArea);
  return (
    area.width > 0 &&
    area.height > 0 &&
    area.width >= Math.min(stage.width, workArea.width) / 2 &&
    area.height >= Math.min(stage.height, workArea.height) / 2
  );
}

/**
 * The window bounds: the saved position when it still covers a display, else the bottom right of
 * the primary work area.
 * @param {Point | undefined} saved
 * @param {Rect[]} workAreas
 * @param {Rect} primary
 * @param {number} scale
 * @returns {Rect}
 */
export function placeWindow(saved, workAreas, primary, scale) {
  const size = windowSize(scale);
  if (saved) {
    const candidate = { x: saved.x, y: saved.y, ...size };
    if (workAreas.some((r) => isVisibleOn(candidate, r))) return candidate;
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
 * Largest visible rectangle across all displays. The bubble stays on one screen,
 * but a transparent stage can span a seam. Scan only work-area edges, not pixels.
 * @param {Rect} bounds @param {Rect[]} workAreas
 * @returns {Rect}
 */
export function avatarArea(bounds, workAreas) {
  const parts = workAreas
    .map((area) => visibleArea(bounds, area))
    .filter((r) => r.width && r.height);
  if (parts.length === 1) return parts[0];
  const xs = [...new Set(parts.flatMap((r) => [r.x, r.x + r.width]))].sort((a, b) => a - b);
  const ys = [...new Set(parts.flatMap((r) => [r.y, r.y + r.height]))].sort((a, b) => a - b);
  let best = { x: 0, y: 0, width: 0, height: 0 };
  // For each horizontal band, extend downward while tracking columns
  // that are covered in every row, including across vertically stacked displays.
  for (let top = 0; top < ys.length - 1; top++) {
    const covered = xs.map(() => true);
    for (let row = top; row < ys.length - 1; row++) {
      const y = ys[row],
        height = ys[row + 1] - ys[top];
      let left = xs[0];
      for (let i = 0; i < xs.length - 1; i++) {
        const x = xs[i];
        covered[i] &&= parts.some(
          (r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height
        );
        if (!covered[i]) left = xs[i + 1];
        const width = xs[i + 1] - left;
        if (width * height > best.width * best.height)
          best = { x: left, y: ys[top], width, height };
      }
    }
  }
  return best;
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
 * @param {Point} [origin] face position in window fractions
 * @returns {[number, number]}
 */
export function gazeFromCursor(cursor, bounds, display, origin = HEAD) {
  const head = { x: bounds.x + bounds.width * origin.x, y: bounds.y + bounds.height * origin.y };
  const clamp = (/** @type {number} */ v) =>
    Math.round(Math.min(1, Math.max(-1, v)) * 1000) / 1000 || 0;
  return [
    clamp((cursor.x - head.x) / (display.width / 2)),
    clamp((head.y - cursor.y) / (display.height / 2)),
  ];
}

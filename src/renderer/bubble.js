// The dialogue box: shows one line at a time, typed out, then hides. Text goes in with
// textContent only, never as HTML.
import { placeBubble } from '../shared/geometry.js';

/** Where the tail points at her head, as a fraction of the window width (about 60 %). */
const TAIL_X = 0.592;
/** Preferred distance from the tail centre to the box's right edge, as a fraction of the width. */
const GAP = 0.13;
/** Space kept from a screen edge when the window is partly off screen, as a fraction of width. */
const EDGE = 0.02;
/** Font scales, largest first, tried when a line does not fit above her head (to 40 %). */
const FONT_SCALES = [0.9, 0.8, 0.7, 0.6, 0.5, 0.4];
/** Lowest the box bottom may drop near the screen top, as a fraction of window height (her head centre is about 0.31). */
const HEAD_LINE = 0.3;
/** Below this above-head scale, flip the box below her head at full size instead. */
const MIN_ABOVE_SCALE = 0.8;
/** Top of the flipped box below her head, as a fraction of window height. */
const BELOW_TOP = 0.42;

/** @typedef {{ x: number, y: number, width: number, height: number }} Area */

/** @param {HTMLElement} el */
export function createBubble(el) {
  let tailX = TAIL_X;
  /** @type {number|undefined} */
  let eyeLine;
  let enabled = true;
  let spoken = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let hideTimer;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let typeTimer;
  /** The visible part of the window viewport, reported by the main process. @type {Area | null} */
  let visible = null;
  /** @type {string[]} */
  let chars = [];
  let shown = 0;

  /** Where the box can sit in the window viewport. @returns {Area} */
  function onScreen() {
    return visible ?? { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  }

  /** Places the box horizontally for its current width, keeping its tail at her head. */
  function position() {
    // Measure from the left edge so a previous offset never caps the shrink-to-fit width.
    el.style.left = '0px';
    el.style.right = 'auto';
    const width = window.innerWidth;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const tailStyle = getComputedStyle(el, '::after');
    const halfTail = parseFloat(tailStyle.borderLeftWidth);
    const borderLeft = parseFloat(style.borderLeftWidth);
    const borderRight = parseFloat(style.borderRightWidth);
    const minTail = Math.min(rect.width / 2, halfTail);
    const maxTail = Math.max(rect.width / 2, rect.width - halfTail);
    const placed = placeBubble({
      width: rect.width,
      area: onScreen(),
      viewportWidth: width,
      tailX: width * tailX,
      preferredTail: rect.width - borderRight - width * GAP - halfTail,
      minTail,
      maxTail,
      margin: width * EDGE,
    });
    el.style.left = `${placed.left}px`;
    el.style.setProperty('--tail-x', `${placed.tail - borderLeft}px`);
  }

  /**
   * Lays out the whole [text] above her head inside the visible screen: cap the box to the
   * on-screen width, shrink the font until it clears the screen top, then place the box between
   * the screen edges with its tail still pointing at her head.
   * @param {string} text
   */
  function layout(text) {
    el.style.fontSize = '';
    el.style.maxWidth = '';
    el.style.left = '';
    el.style.right = '';
    el.style.bottom = '';
    el.style.top = '';
    el.classList.remove('below');
    el.style.removeProperty('--tail-x');
    el.textContent = text;
    const width = window.innerWidth;
    const height = window.innerHeight;
    const area = onScreen();
    const style = getComputedStyle(el);
    const margin = width * EDGE;
    const leftEdge = area.x > 0 ? area.x + margin : 0;
    const rightEdge = Math.min(area.x + area.width, width) - margin;
    const padAndBorder =
      parseFloat(style.paddingLeft) +
      parseFloat(style.paddingRight) +
      parseFloat(style.borderLeftWidth) +
      parseFloat(style.borderRightWidth);
    // The CSS right anchor caps the default box; a clipped screen edge may cap it further.
    const maxBox = Math.min(width - parseFloat(style.right), rightEdge - leftEdge);
    el.style.maxWidth = `${Math.max(0, maxBox - padAndBorder)}px`;
    el.style.left = '0px';
    el.style.right = 'auto';
    const topEdge = area.y > 0 ? area.y + margin : 0;
    const baseBottom = parseFloat(style.bottom);
    const above = eyeLine === undefined ? HEAD_LINE : eyeLine - 0.06;
    const maxDrop = Math.max(0, height * above - (height - baseBottom));
    let dropped = 0;
    if (area.y > 0) {
      const needed = topEdge - el.getBoundingClientRect().top;
      dropped = Math.min(maxDrop, Math.max(0, needed));
      if (dropped > 0) el.style.bottom = `${baseBottom - dropped}px`;
    }
    const base = parseFloat(style.fontSize);
    let scale = 1;
    for (const next of FONT_SCALES) {
      if (el.getBoundingClientRect().top >= topEdge) break;
      scale = next;
      el.style.fontSize = `${base * next}px`;
    }
    const overflow = topEdge - el.getBoundingClientRect().top;
    if (overflow > 0) {
      dropped += overflow;
      el.style.bottom = `${baseBottom - dropped}px`;
    }
    if (area.y > 0 && scale < MIN_ABOVE_SCALE) {
      const aboveFont = el.style.fontSize;
      const aboveBottom = el.style.bottom;
      el.style.fontSize = '';
      el.style.bottom = '';
      const boxHeight = el.getBoundingClientRect().height;
      const visibleTop = area.y + margin;
      const visibleBottom = Math.min(area.y + area.height, height) - margin;
      if (boxHeight <= visibleBottom - visibleTop) {
        el.classList.add('below');
        const top = Math.min(
          Math.max(height * (eyeLine === undefined ? BELOW_TOP : eyeLine + 0.11), visibleTop),
          Math.max(visibleTop, visibleBottom - boxHeight)
        );
        el.style.top = `${top}px`;
        el.style.bottom = 'auto';
        position();
        return;
      }
      el.style.fontSize = aboveFont;
      el.style.bottom = aboveBottom;
    }
    position();
  }

  function hide() {
    clearTimeout(hideTimer);
    clearInterval(typeTimer);
    el.hidden = true;
    el.textContent = '';
    chars = [];
    shown = 0;
    spoken = false;
  }

  // Font loading can finish after typing starts, the line changes, or the bubble closes.
  function reflow() {
    if (!enabled || el.hidden || chars.length === 0) return;
    layout(chars.join(''));
    el.textContent = chars.slice(0, shown).join('');
    position();
  }

  return {
    /** @param {boolean} on */
    setEnabled(on) {
      enabled = on;
      if (!on) hide();
    },
    /** @param {(Area & { desktop?: Area, language?: import('../voice/config.js').VoiceLanguage }) | null} area
     * @param {import('../shared/geometry.js').Point} [head] */
    setArea(area, head) {
      tailX = head?.x ?? TAIL_X;
      eyeLine = head?.y;
      visible = area;
      const lang = area?.language === 'zh' ? 'zh-TW' : area?.language;
      if (lang && lang !== el.lang) {
        // The first switch back from Mandarin can load Yusei for the first time.
        // Remeasure in both directions without holding up typing or playback.
        if (lang === 'zh-TW' || el.lang === 'zh-TW') {
          const font = lang === 'zh-TW' ? '500 16px "LXGW WenKai TC"' : '16px "Yusei Magic"';
          void document.fonts.load(font).then(reflow, reflow);
        }
        el.lang = lang;
      }
      reflow();
    },
    /**
     * Types [text] out (at most 60 ms a character, done within a third of [seconds] and 1.5 s),
     * keeps it, then hides.
     * @param {string} text @param {number} seconds @param {boolean} [fromAudio]
     */
    say(text, seconds, fromAudio = false) {
      if (!enabled) return;
      hide();
      spoken = fromAudio;
      chars = [...text];
      const step = Math.min(60, Math.min(1500, (seconds * 1000) / 3) / Math.max(1, chars.length));
      el.hidden = false;
      layout(text);
      el.textContent = '';
      position();
      typeTimer = setInterval(() => {
        shown++;
        el.textContent = chars.slice(0, shown).join('');
        position();
        if (shown >= chars.length) clearInterval(typeTimer);
      }, step);
      hideTimer = setTimeout(hide, seconds * 1000);
    },
    // A replacement line owns its own timer, even if the previous audio ends late.
    endSpeech() {
      if (!spoken) return;
      clearTimeout(hideTimer);
      hideTimer = setTimeout(hide, 1500);
    },
    hide,
    get visible() {
      return !el.hidden;
    },
  };
}

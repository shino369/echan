// The dialogue box: shows one line at a time, typed out, then hides. Text goes in with
// textContent only, never as HTML.

/** @param {HTMLElement} el */
export function createBubble(el) {
  let enabled = true;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let hideTimer;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let typeTimer;

  function hide() {
    clearTimeout(hideTimer);
    clearInterval(typeTimer);
    el.hidden = true;
    el.textContent = '';
  }

  return {
    /** @param {boolean} on */
    setEnabled(on) {
      enabled = on;
      if (!on) hide();
    },
    /**
     * Types [text] out (at most 60 ms a character, done within a third of [seconds] and 1.5 s),
     * keeps it, then hides.
     * @param {string} text @param {number} seconds
     */
    say(text, seconds) {
      if (!enabled) return;
      hide();
      const chars = [...text];
      const step = Math.min(60, Math.min(1500, (seconds * 1000) / 3) / Math.max(1, chars.length));
      let shown = 0;
      el.hidden = false;
      typeTimer = setInterval(() => {
        shown++;
        el.textContent = chars.slice(0, shown).join('');
        if (shown >= chars.length) clearInterval(typeTimer);
      }, step);
      hideTimer = setTimeout(hide, seconds * 1000);
    },
    hide,
    get visible() {
      return !el.hidden;
    },
  };
}

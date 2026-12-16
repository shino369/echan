// Mouse handling for a click-through window: the main process forwards mouse moves while it
// ignores clicks, so the renderer decides whether the cursor is over her (by canvas alpha) and
// asks main to take clicks only then. Drag moves the window; a click reacts by hit area.

const ALPHA_HIT = 16;
const DRAG_PX = 4;
const DOUBLE_MS = 300;

/**
 * @param {{ player: any, host: any, run: (command: unknown) => unknown, hasCue: (name: string) => boolean }} options
 */
export function attachPointer({ player, host, run, hasCue }) {
  const canvas = /** @type {HTMLCanvasElement} */ (player.canvas);
  const gl = /** @type {WebGLRenderingContext} */ (
    canvas.getContext('webgl2') ?? canvas.getContext('webgl')
  );
  /** @type {[number, number] | null} */
  let pointer = null;
  let over = false;
  /** @type {{ x: number, y: number, id?: number } | null} */
  let down = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let clickTimer;
  const pixel = new Uint8Array(4);

  /** The canvas alpha under the pointer; read right after a draw, while the buffer is valid. */
  function alphaUnderPointer() {
    if (!pointer || !gl) return 0;
    const rect = canvas.getBoundingClientRect();
    const ratioX = canvas.width / rect.width;
    const ratioY = canvas.height / rect.height;
    const x = Math.floor((pointer[0] - rect.left) * ratioX);
    const y = Math.floor(canvas.height - 1 - (pointer[1] - rect.top) * ratioY);
    if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return 0;
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    return pixel[3];
  }

  const draw = player.draw.bind(player);
  player.draw = () => {
    draw();
    const now = down !== null || alphaUnderPointer() > ALPHA_HIT;
    if (now !== over) {
      over = now;
      host.pointer(over);
    }
  };

  /** @param {string} cue */
  const react = (cue) => {
    if (hasCue(cue)) run({ cue });
  };

  function cancelDrag() {
    if (!down) return;
    if (down.id !== undefined) {
      try {
        canvas.releasePointerCapture?.(down.id);
      } catch {
        // already released
      }
    }
    down = null;
    host.dragEnd();
  }

  window.addEventListener('pointermove', (e) => {
    pointer = [e.clientX, e.clientY];
    if (down && e.buttons === 0) cancelDrag();
  });
  document.addEventListener('mouseleave', () => {
    pointer = null;
  });
  window.addEventListener('blur', cancelDrag);
  window.addEventListener('pointercancel', cancelDrag);
  window.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !over) return;
    down = { x: e.screenX, y: e.screenY, id: e.pointerId };
    try {
      canvas.setPointerCapture?.(e.pointerId);
    } catch {
      // synthetic events may have no active pointer
    }
    host.dragStart();
  });
  window.addEventListener('pointerup', (e) => {
    if (!down) return;
    const start = down;
    cancelDrag();
    const moved = Math.hypot(e.screenX - start.x, e.screenY - start.y) > DRAG_PX;
    if (moved) return;
    if (clickTimer) {
      clearTimeout(clickTimer);
      clickTimer = undefined;
      react('surprised');
      return;
    }
    const area = player.hitTest(e.clientX, e.clientY);
    clickTimer = setTimeout(() => {
      clickTimer = undefined;
      react(typeof area === 'string' && /head/i.test(area) ? 'pat' : 'shy');
    }, DOUBLE_MS);
  });
  window.addEventListener(
    'wheel',
    (e) => {
      if (over && e.deltaY !== 0) host.scale(-e.deltaY);
    },
    { passive: true }
  );
  window.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (over) host.menu();
  });
}

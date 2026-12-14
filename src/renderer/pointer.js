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
  const gl = /** @type {WebGLRenderingContext} */ (canvas.getContext('webgl'));
  /** @type {[number, number] | null} */
  let pointer = null;
  let over = false;
  /** @type {{ x: number, y: number } | null} */
  let down = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let clickTimer;
  const pixel = new Uint8Array(4);

  /** The canvas alpha under the pointer; read right after a draw, while the buffer is valid. */
  function alphaUnderPointer() {
    if (!pointer) return 0;
    const rect = canvas.getBoundingClientRect();
    const ratio = canvas.width / rect.width;
    const x = Math.floor((pointer[0] - rect.left) * ratio);
    const y = Math.floor(canvas.height - (pointer[1] - rect.top) * ratio);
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

  window.addEventListener('mousemove', (e) => (pointer = [e.clientX, e.clientY]));
  document.addEventListener('mouseleave', () => {
    pointer = null;
  });
  window.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !over) return;
    down = { x: e.screenX, y: e.screenY };
    host.dragStart();
  });
  window.addEventListener('mouseup', (e) => {
    if (!down) return;
    host.dragEnd();
    const moved = Math.hypot(e.screenX - down.x, e.screenY - down.y) > DRAG_PX;
    down = null;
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
      react(area === 'HitAreaHead' ? 'pat' : 'shy');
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

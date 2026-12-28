import { BrowserWindow, dialog } from 'electron';
import { fileURLToPath } from 'node:url';

// The offline renderer only receives display text and a local WAV. The CLI owns
// consent, network access and activation. A closed window cancels the job.
/** @param {import('node:child_process').ChildProcess} child @param {boolean} hidden */
export function showVoiceSetup(child, hidden) {
  /** @type {BrowserWindow | undefined} */
  let win;
  let closed = false,
    failed = false,
    ready = false,
    waiting = false;
  /** @type {{type:string,text?:string,audio?:string}|undefined} */
  let current;
  const send = () => {
    if (ready && win && !win.isDestroyed() && current) win.webContents.send('setup:state', current);
  };
  const reply = (/** @type {string} */ action) => {
    if (child.connected) child.send(action, () => {});
  };
  function open() {
    const view = new BrowserWindow({
      title: 'Voice setup',
      width: 530,
      height: 400,
      minWidth: 430,
      minHeight: 360,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: '#faf8fb',
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        preload: fileURLToPath(new URL('../preload/voice-setup.cjs', import.meta.url)),
      },
    });
    win = view;
    if (hidden) view.setOpacity(0);
    view.on('closed', () => {
      closed = true;
      reply('cancel');
    });
    const wc = view.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (event) => event.preventDefault());
    wc.on('render-process-gone', () => view.destroy());
    wc.ipc.on('setup:continue', () => {
      if (!waiting || closed) return;
      waiting = false;
      reply('continue');
    });
    view
      .loadURL('echan://app/renderer/voice-setup.html')
      .then(() => {
        if (view.isDestroyed()) return;
        ready = true;
        send();
        if (hidden) view.showInactive();
        else view.show();
      })
      .catch(() => {
        if (closed || view.isDestroyed()) return;
        view.destroy();
        if (!hidden) dialog.showErrorBox('Voice setup', 'Could not open voice setup.');
      });
  }
  child.on('message', (message) => {
    if (closed) return;
    current = /** @type {NonNullable<typeof current>} */ (message);
    failed = current.type === 'error';
    waiting = current.type === 'confirm' || current.type === 'sample';
    if (!win) open();
    send();
  });
  child.once('close', (code) => {
    if (closed || failed) return;
    if (code !== 0) {
      current = {
        type: 'error',
        text: 'Voice setup could not finish. Run echan voice status and check docs/voice.md.',
      };
      if (!win) open();
      send();
    } else win?.close();
  });
}

const { ipcRenderer } = require('electron');

globalThis.addEventListener('DOMContentLoaded', () => {
  const get = (id) => globalThis.document.getElementById(id);
  const next = get('next'),
    cancel = get('cancel'),
    sample = get('sample'),
    bar = get('progress');
  const player = new globalThis.Audio();
  cancel.onclick = () => globalThis.close();
  next.onclick = () => {
    player.pause();
    next.disabled = true;
    sample.hidden = true;
    ipcRenderer.send('setup:continue');
  };
  sample.onclick = () => {
    player.currentTime = 0;
    player.play().catch(() => {
      sample.textContent = 'Audio unavailable';
    });
  };
  ipcRenderer.on('setup:state', (_, state) => {
    const { type, text, audio } = state;
    const error = type === 'error',
      preview = type === 'sample',
      confirm = type === 'confirm';
    get('heading').textContent = confirm
      ? 'Set up this voice?'
      : preview
        ? 'Your voice is ready'
        : error
          ? 'Setup couldn’t finish'
          : 'Setting up your voice';
    get('detail').textContent = preview
      ? 'Listen to a short sample before continuing.'
      : (text || '').replace(/\nDownload and set up\? \[y\/N\] $/, '');
    get('note').textContent = confirm
      ? 'Files are downloaded once. You can cancel before switching.'
      : preview
        ? 'The sample was generated on this device.'
        : error
          ? 'Check the setup guide in docs/voice.md.'
          : 'You can keep using E-chan while setup runs.';
    next.hidden = !confirm && !preview;
    next.disabled = false;
    next.textContent = confirm ? 'Download & set up' : 'Use voice';
    sample.hidden = !preview;
    if (preview) player.src = 'data:audio/wav;base64,' + audio;
    cancel.textContent = error ? 'Close' : 'Cancel';
    bar.hidden = type !== 'progress';
    const percent = text?.match(/(\d+)%$/);
    if (percent) bar.value = +percent[1];
    else bar.removeAttribute('value');
  });
});

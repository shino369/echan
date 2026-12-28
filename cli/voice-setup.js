// Loaded only by explicit voice commands, never by the daemon or a hook.
import path from 'node:path';
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { mkdir, rename, rmdir, writeFile } from 'node:fs/promises';
import { dataDir, settingsPath } from '../src/shared/paths.js';
import { loadConfig } from '../src/voice/config.js';
import { dramaPath, englishTake, kittenPaths, stopEnglish } from '../src/voice/english.js';
import { managedServer, voxCommand } from '../src/voice/vox.js';
import {
  builds,
  installAsset,
  run,
  weights,
  requireVacant,
  withStage,
  withCleanup,
} from './voice-assets.js';

/** @typedef {'en'|'zh'|'en-whisper'} Target */
/** @typedef {import('./voice-assets.js').Progress} Progress */
/** @typedef {{
 * yes?:boolean, ask?:(message:string)=>Promise<string>, report?:(message:string)=>void, signal?:AbortSignal,
 * preview?:(pcm:Buffer,rate:number)=>Promise<boolean>, probe?:typeof probe
 * }} Options */

/** Windows X_OK only checks existence. Read the PE headers without running
 * user-specified tools or loading the full binary before consent. @param {string} file */
export function windowsExecutable(file) {
  if (!/\.(?:exe|com)$/i.test(file)) return false;
  const fd = openSync(file, 'r');
  try {
    const header = Buffer.alloc(64);
    if (readSync(fd, header, 0, 64, 0) !== 64 || header.toString('ascii', 0, 2) !== 'MZ')
      return false;
    const offset = header.readUInt32LE(60);
    if (readSync(fd, header, 0, 24, offset) !== 24 || header.readUInt32LE(0) !== 0x4550)
      return false;
    // IMAGE_FILE_EXECUTABLE_IMAGE must be set, IMAGE_FILE_DLL must be clear.
    if ((header.readUInt16LE(22) & 0x2002) !== 2) return false;
    const sections = header.readUInt16LE(6);
    const optionalSize = header.readUInt16LE(20);
    if (!sections || sections > 96 || optionalSize < 96) return false;
    const table = offset + 24 + optionalSize;
    const size = fstatSync(fd).size;
    if (table + 40 * sections > size) return false;
    if (readSync(fd, header, 0, 2, offset + 24) !== 2) return false;
    const magic = header.readUInt16LE(0);
    if (magic !== 0x10b && magic !== 0x20b) return false;
    if (magic === 0x20b && optionalSize < 112) return false;
    // A partial copy may still contain intact DOS and PE headers.
    let hasData = false;
    for (let i = 0; i < sections; i++) {
      if (readSync(fd, header, 0, 40, table + i * 40) !== 40) return false;
      const bytes = header.readUInt32LE(16);
      const start = header.readUInt32LE(20);
      if (!bytes) continue;
      if (start < table + 40 * sections || start + bytes > size) return false;
      hasData = true;
    }
    return hasData;
  } finally {
    closeSync(fd);
  }
}

/** @param {string} file */
function canRun(file) {
  try {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    if (process.platform === 'win32') return windowsExecutable(file);
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** @param {string} command */
function executable(command) {
  if (path.isAbsolute(command) || command.includes(path.sep) || command.includes('/'))
    return canRun(command) ? command : undefined;
  const windows = process.platform === 'win32';
  const exe = windows && !/\.(?:exe|com|cmd|bat)$/i.test(command) ? command + '.exe' : command;
  return (process.env.PATH ?? '')
    .split(path.delimiter)
    .map((p) => (windows ? p.replace(/^"(.*)"$/, '$1') : p))
    .filter((p) => path.isAbsolute(p))
    .map((p) => path.join(p, exe))
    .find(canRun);
}

/** @param {string} cache @param {string} repo @param {string[]} files */
function snapshot(cache, repo, files) {
  const base = path.join(cache, 'models--' + repo);
  const rev = readFile(path.join(base, 'refs', 'main')).trim();
  if (!/^[0-9a-f]{40}$/.test(rev)) return [];
  return files.map((f) => path.join(base, 'snapshots', rev, f));
}
/** @param {string} file */
function readFile(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function uvPath() {
  return path.join(
    dataDir(),
    'voice-tools',
    'uv-0.11.6',
    process.platform === 'win32' ? 'uv.exe' : 'uv'
  );
}
/** @param {Progress} ui @param {import('./voice-assets.js').Asset} runtime */
async function installKitten(ui, runtime) {
  const dir = path.join(dataDir(), 'kitten');
  const uv = uvPath();
  requireVacant(path.join(dir, 'venv'));
  if (!canRun(uv)) await installAsset(runtime, uv, ui, true);
  await mkdir(dir, { recursive: true });
  await withStage(path.join(dir, '.setup-'), ui, async (tmp) => {
    const venv = path.join(tmp, 'venv');
    const py = path.join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    const env = {
      UV_NO_CONFIG: '1',
      UV_CACHE_DIR: path.join(path.dirname(uv), 'cache'),
      UV_PYTHON_INSTALL_DIR: path.join(dir, 'python'),
      TEMP: tmp,
      TMP: tmp,
      TMPDIR: tmp,
    };
    await run(
      uv,
      ['venv', '--relocatable', '--python', '3.12', venv],
      ui,
      'Creating a private Python 3.12 environment',
      env
    );
    const pip = ['pip', 'install', '--python', py, '--only-binary', ':all:'];
    const index =
      process.platform === 'darwin'
        ? []
        : [
            '--index-url',
            'https://download.pytorch.org/whl/' + (executable('nvidia-smi') ? 'cu130' : 'cpu'),
          ];
    await run(
      uv,
      [...pip, ...index, 'torch==2.11.0', 'torchaudio==2.11.0'],
      ui,
      'Installing PyTorch and torchaudio',
      env
    );
    await run(
      uv,
      [...pip, 'kittenml==0.9.9', 'transformers==5.27.1', 'torch==2.11.0', 'torchaudio==2.11.0'],
      ui,
      'Installing KittenTTS 2',
      env
    );
    ui.signal.throwIfAborted();
    requireVacant(path.join(dir, 'venv'));
    await rename(venv, path.join(dir, 'venv'));
  });
}

/** Validate every destination before scheduling any downloads. @param {string} file */
function hasModel(file) {
  const existing = statSync(file, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw Error('Expected a regular file at ' + file);
  if (!existing) requireVacant(file);
  return !!existing;
}

/** @param {Target} target */
export function voicePlan(target) {
  const build = builds[process.platform + '-' + process.arch];
  /** @type {string[]} */
  const files = [];
  /** @type {{detail:string,install:(ui:Progress)=>Promise<void>}[]} */
  const steps = [];
  if (target === 'en') {
    const { python, cache } = kittenPaths();
    const interpreter = executable(python);
    if (!interpreter) {
      if (process.env.ECHAN_KITTEN_PYTHON)
        throw Error('Check ECHAN_KITTEN_PYTHON. The selected Python was not found.');
      if (!build) throw Error('Install Kitten manually on this platform. See docs/voice.md.');
      requireVacant(path.join(dataDir(), 'kitten', 'venv'));
      if (!canRun(uvPath())) requireVacant(path.dirname(uvPath()));
      steps.push({
        detail: 'Private Python 3.12, uv, PyTorch and KittenML (up to several GB)',
        install: (ui) => installKitten(ui, build.uv),
      });
    }
    files.push(interpreter ?? python);
    const cached = [
      ...snapshot(cache, 'KittenML--kitten-tts-2', [
        'config.json',
        'lm/model-ternary.safetensors',
        'lm/tokenizer.json',
        'speaker/model.safetensors',
      ]),
      ...snapshot(cache, 'ResembleAI--chatterbox-turbo', ['s3gen_meanflow.safetensors']),
    ];
    if (cached.filter(hasModel).length !== 5) {
      steps.push({
        detail: 'KittenTTS 2 and vocoder from Hugging Face (about 2.1 GB)',
        install: (ui) =>
          run(
            python,
            ['-I', path.join(import.meta.dirname, '../src/voice/kitten.py'), cache, '--prepare'],
            ui,
            'Downloading English weights and vocoder'
          ),
      });
    }
    files.push(...cached);
  } else {
    const whisper = target === 'en-whisper';
    const [server, , model, , projector] = voxCommand();
    if (!whisper) {
      const bin = executable(server);
      if (bin) files.push(bin);
      else {
        if (process.env.ECHAN_VOX_SERVER)
          throw Error('Check ECHAN_VOX_SERVER. The selected llama-server was not found.');
        if (!build) throw Error('Install llama-server with VoxCPM2 support. See docs/voice.md.');
        requireVacant(path.dirname(managedServer()));
        steps.push({
          detail: 'llama.cpp b13494 from GitHub (up to 32 MB)',
          install: (ui) => installAsset(build.vox, managedServer(), ui, true),
        });
      }
    }
    const paths = whisper ? [dramaPath()] : [model, projector];
    for (const [index, file] of paths.entries()) {
      const asset = weights[whisper ? 2 : index];
      files.push(file);
      if (!hasModel(file)) {
        steps.push({
          detail:
            path.basename(asset.url) +
            ' from Hugging Face (' +
            (asset.bytes / 1e9).toFixed(2) +
            ' GB)',
          install: (ui) => installAsset(asset, file, ui),
        });
      }
    }
  }
  const { speech, device } = target === 'en-whisper' ? loadConfig(settingsPath()) : {};
  if (target === 'en-whisper') {
    const worker = speech && executable(speech);
    if (!worker)
      throw Error(
        'English whispers require speech.cpp. Install it or check tts.speech before downloading Drama 3.'
      );
    files.push(worker);
  }
  const signature = JSON.stringify([
    speech,
    device,
    files.map((f) => {
      const st = statSync(f, { throwIfNoEntry: false });
      return [f, st?.size, st?.mtimeMs];
    }),
  ]);
  return { steps, signature };
}

/** Synthesize a fixed offline line. No session text, saved voice switch, or speaker output.
 * @param {Target} target @param {Progress} ui */
async function probe(target, ui) {
  const zh = target === 'zh';
  const whisper = target === 'en-whisper';
  const { speech, device } = loadConfig(settingsPath());
  try {
    const sample = await englishTake(
      { language: zh ? 'zh' : 'en', speech, device, synthTimeoutMs: 180000 },
      zh ? '你好，我來啦！' : whisper ? 'Good night.' : 'Hi! Nice to meet you.',
      whisper,
      undefined,
      () => !ui.signal.aborted
    );
    if (
      sample.pcm.length < sample.rate * 0.4 ||
      !sample.pcm.some((b, i) => i % 2 === 1 && b > 1 && b < 254)
    )
      throw Error('No usable audio from the voice.');
    return sample;
  } finally {
    await stopEnglish({ wait: true });
  }
}

/** @param {Target|'ja'} target @param {Options} options */
export async function prepareVoice(target, options) {
  if (target === 'ja') return;
  const ui = {
    report: options.report ?? (() => {}),
    signal: options.signal ?? new AbortController().signal,
  };
  const root = path.join(dataDir(), 'voice-tools');
  const stamp = path.join(root, target + '.ready');
  const plan = voicePlan(target);
  if (!plan.steps.length && readFile(stamp) === plan.signature) return;
  const title = {
    en: 'English · KittenTTS 2',
    zh: 'Mandarin · VoxCPM2',
    'en-whisper': 'English whisper · Drama 3',
  }[target];
  if (plan.steps.length && !options.yes) {
    const prompt =
      title + '\n' + plan.steps.map((s) => s.detail).join('\n') + '\nDownload and set up? [y/N] ';
    if (!options.ask)
      throw Error(
        prompt + '\nFix: run echan voice setup ' + target + ' --yes to approve the download.'
      );
    if (!/^y(es)?$/i.test((await options.ask(prompt)).trim()))
      throw Error('Voice setup cancelled.');
  }
  ui.signal.throwIfAborted();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const lock = path.join(root, 'setup.lock');
  try {
    await mkdir(lock);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
    throw Error('Voice setup is busy. If no setup is running, remove ' + lock + ' and retry.', {
      cause: error,
    });
  }
  await withCleanup(
    lock,
    ui,
    async () => {
      // Another installer can finish while the consent window is open.
      const current = voicePlan(target);
      if (!current.steps.length && readFile(stamp) === current.signature) return;
      for (const step of current.steps) {
        if (!plan.steps.some((approved) => approved.detail === step.detail))
          throw Error('Setup requirements changed. Try again.');
        ui.signal.throwIfAborted();
        await step.install(ui);
      }
      ui.signal.throwIfAborted();
      const installed = voicePlan(target);
      if (installed.steps.length) throw Error('Voice files are incomplete. See docs/voice.md.');
      ui.report('Testing ' + title + ' locally…');
      const { pcm, rate } = await (options.probe ?? probe)(target, ui);
      ui.signal.throwIfAborted();
      if (options.preview && !(await options.preview(pcm, rate)))
        throw Error('Voice setup cancelled.');
      ui.signal.throwIfAborted();
      await writeFile(stamp, installed.signature, { mode: 0o600 });
    },
    () => rmdir(lock)
  );
}

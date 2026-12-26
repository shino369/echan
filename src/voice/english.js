// Kitten and speech.cpp both send 16-bit mono PCM over private line-delimited
// pipes. Keep at most one English model resident between requests.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { dataDir } from '../shared/paths.js';

const folder = fileURLToPath(new URL('.', import.meta.url));
const idleMs = 60000;

export function kittenPaths() {
  const base = path.join(dataDir(), 'kitten');
  const python =
    process.env.ECHAN_KITTEN_PYTHON ||
    path.join(base, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const cache = process.env.ECHAN_KITTEN_CACHE || path.join(base, 'cache');
  return { python, cache };
}

/** @param {string} speech @param {boolean} whisper */
export function workerCommand(speech, whisper) {
  if (whisper) {
    const model =
      process.env.ECHAN_ENGLISH_DRAMA ||
      path.join(os.homedir(), 'Models', 'drama-3', 'Drama-35B-A3B-v3-Q4_K.gguf');
    return [
      speech,
      'worker',
      model,
      '--add-voice',
      'echan=' + path.join(folder, 'voices', 'echan-en-whisper.voice.gguf'),
    ];
  }
  const { python, cache } = kittenPaths();
  return [python, '-I', '-u', path.join(folder, 'kitten.py'), cache];
}

/** @typedef {{pcm:Buffer,rate:number}} Take */
/** @typedef {{resolve:(a:Take)=>void,reject:(e:Error)=>void, request:string, chunks:Buffer[], bytes:number, timer:NodeJS.Timeout, watch:NodeJS.Timeout}} Pending */

class Worker {
  /** @type {Pending|null} */
  pending = null;
  /** @type {NodeJS.Timeout|undefined} */
  idle;
  rate = 0;
  closed = false;
  /** @param {string[]} command */
  constructor(command) {
    this.command = command;
    const [bin, ...args] = command;
    this.label = args[0] === 'worker' ? 'Drama 3 whisper' : 'KittenTTS 2';
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.child = child;
    child.once('error', () => this.stop('cannot start worker'));
    child.stdin.on('error', () => this.stop('broken input'));
    child.once('close', () => this.stop('worker exited'));
    const lines = createInterface({ input: child.stdout });
    lines.on('error', () => this.stop('broken output'));
    lines.on('line', (line) => this.receive(line));
  }
  /** @param {string} line */
  receive(line) {
    const p = this.pending;
    if (!p) return;
    try {
      const message = JSON.parse(line);
      if (message.type === 'ready') {
        const rate = message.model.sample_rate;
        if (
          this.rate ||
          message.protocol !== 4 ||
          !Number.isInteger(rate) ||
          rate < 8000 ||
          rate > 192000
        )
          return this.stop('unsupported worker');
        this.rate = rate;
        this.child.stdin.write(p.request);
      } else if (message.type === 'chunk') {
        const pcm = Buffer.from(message.pcm, 'base64');
        p.bytes += pcm.length;
        if (pcm.length % 2 || p.bytes > this.rate * 2 * 60) return this.stop('invalid PCM');
        p.chunks.push(pcm);
      } else if (message.type === 'end') {
        if (!p.bytes || message.stop !== 'complete' || message.samples * 2 !== p.bytes)
          return this.stop('incomplete audio');
        this.clear();
        this.idle = setTimeout(() => this.stop(), idleMs);
        p.resolve({ pcm: Buffer.concat(p.chunks), rate: this.rate });
      } else if (message.type !== 'progress') {
        const code = message.error?.code;
        this.stop(typeof code === 'string' && /^\w{1,48}$/.test(code) ? code : 'worker failed');
      }
    } catch {
      this.stop('invalid worker response');
    }
  }
  clear() {
    if (this.pending) {
      clearTimeout(this.pending.timer);
      clearInterval(this.pending.watch);
      this.pending = null;
    }
    clearTimeout(this.idle);
  }
  stop(reason = 'cancelled') {
    if (this.closed) return;
    this.closed = true;
    this.pending?.reject(new Error(this.label + ': ' + reason + ' (see docs/voice.md)'));
    this.clear();
    this.child.kill();
  }
  /** @param {string} request @param {number} ms @param {()=>boolean} alive @returns {Promise<Take>} */
  render(request, ms, alive) {
    clearTimeout(this.idle);
    return new Promise((resolve, reject) => {
      this.pending = {
        request,
        resolve,
        reject,
        chunks: [],
        bytes: 0,
        timer: setTimeout(() => this.stop('timeout'), ms),
        watch: setInterval(() => {
          if (!alive()) this.stop();
        }, 100),
      };
      if (this.rate) this.child.stdin.write(request);
    });
  }
}

/** @type {Worker|undefined} */
let worker;
export function stopEnglish() {
  worker?.stop();
  worker = undefined;
}

/**
 * @param {Pick<import('./config.js').VoiceConfig,'speech'|'synthTimeoutMs'>} config
 * @param {string} text @param {boolean} whisper @param {number|undefined} seed
 * @param {()=>boolean} alive
 */
export async function englishTake(config, text, whisper, seed, alive) {
  if (!alive()) throw Error('cancelled');
  const command = workerCommand(config.speech, whisper);
  if (
    !worker ||
    worker.closed ||
    worker.pending ||
    worker.command.join('\0') !== command.join('\0')
  ) {
    stopEnglish();
    worker = new Worker(command);
  }
  const request = {
    type: 'synthesize',
    id: 'take',
    text: whisper ? '[whispers] ' + text : text,
    voice: 'echan',
    seed: seed ?? (whisper ? 42 : 13),
  };
  return worker.render(JSON.stringify(request) + '\n', config.synthTimeoutMs, alive);
}

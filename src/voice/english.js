// Keep one auxiliary voice model resident. Kitten and Drama use protocol 4
// pipes. Vox uses a local llama-server with the same cancellation lifecycle.
import { VoxServer, voxCommand, voxInput } from './vox.js';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { dataDir } from '../shared/paths.js';

const folder = fileURLToPath(new URL('.', import.meta.url));
const idleMs = 60000;
const progressIdleMs = 5 * idleMs;

export function kittenPaths() {
  const base = path.join(dataDir(), 'kitten');
  const python =
    process.env.ECHAN_KITTEN_PYTHON ||
    path.join(base, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const cache = process.env.ECHAN_KITTEN_CACHE || path.join(base, 'cache');
  return { python, cache };
}

export function dramaPath() {
  return (
    process.env.ECHAN_ENGLISH_DRAMA ||
    path.join(os.homedir(), 'Models', 'drama-3', 'Drama-35B-A3B-v3-Q4_K.gguf')
  );
}

/** @param {string} speech @param {boolean} whisper @param {string|null} [device] */
export function workerCommand(speech, whisper, device) {
  if (whisper) {
    const model = dramaPath();
    return [
      speech,
      'worker',
      model,
      ...(device ? ['--device', device] : []),
      '--add-voice',
      'echan=' + path.join(folder, 'voices', 'english', 'echan-en-whisper.voice.gguf'),
    ];
  }
  const { python, cache } = kittenPaths();
  return [python, '-I', '-u', path.join(folder, 'kitten.py'), cache];
}

// Kitten's native English expression goes on the synthesis request alone.
// Prefer neutral speech to guessing the mood of an ordinary technical line.
/** @param {string} text */
function kittenEmotion(text) {
  const line = text.trim().toLowerCase().replaceAll('’', "'");
  if (!line || line.startsWith('[')) return null;
  if (/^(?:i'm sorry\b|sorry[,.! ]|unfortunately\b|bad news\b)/.test(line)) return 'sad';
  if (/^(?:uh[ -]oh\b|oh no\b|i'm (?:worried|afraid)\b)/.test(line)) return 'nervous';
  if (
    /\b(?:take a break|rest your eyes|sleep well|sweet dreams|i'm (?:right )?here|i'll be (?:right )?here|i've got you|thank you|thanks for|don't worry)\b/.test(
      line
    )
  )
    return 'tender';
  if (
    /^(?:(?:oh,? )?wow\b|whoa\b|really\?!|wait,? what\b|that's (?:unexpected|surprising)\b)/.test(
      line
    )
  )
    return 'surprised';
  if (
    /^(?:let me (?:check|think|compare|look|investigate|take a (?:closer )?look)|i'm (?:checking|looking|comparing|investigating|trying|testing)|i wonder)\b/.test(
      line
    )
  )
    return 'contemplative';
  if (/^i can't wait to\b/.test(line)) return 'excited';
  // Don't celebrate questions, negated results or partial failures.
  if (
    line.includes('?') ||
    /\b(?:no|none|neither|zero|0|not|never|nothing|unless|if|but|except|[a-z]+n't)\b/.test(line)
  )
    return null;
  if (
    /\b(?:tests?|build|checks?|deployment|install|update) (?:has |have )?(?:failed|broke|crashed)\b/.test(
      line
    )
  )
    return 'nervous';
  if (/\b(?:failed|failure|failures|broken|error|errors)\b/.test(line)) return null;
  if (/^(?:we did it|yay|hooray|it finally works)\b/.test(line)) return 'excited';
  // Require a direct statement, not a quote, pending check or partial count.
  if (
    /^(?:good news|great news|nice work|great job|well done|welcome back|good morning|(?:all (?:the )?|both |the |our )?(?:[1-9]\d* )?(?:tests?|checks?|build) (?:all )?passed|(?:it|that) works now)\b/.test(
      line
    )
  )
    return 'joyful';
  return null;
}

/** @typedef {{pcm:Buffer,rate:number}} Take */
/** @typedef {{resolve:(a:Take)=>void,reject:(e:Error)=>void, request:string, chunks:Buffer[], bytes:number, timer:NodeJS.Timeout, watch:NodeJS.Timeout}} Pending */

class Worker {
  /** @type {Pending|null} */
  pending = null;
  /** @type {NodeJS.Timeout|undefined} */
  idle;
  /** @type {NodeJS.Timeout|undefined} */
  force;
  rate = 0;
  draining = false;
  keepAliveMs = idleMs;
  closed = false;
  /** @param {string[]} command @param {boolean} mandarin */
  constructor(command, mandarin) {
    this.command = command;
    const [bin, ...args] = command;
    const vox = (this.vox = mandarin ? new VoxServer() : null);
    this.label = vox ? 'VoxCPM2' : args[0] === 'worker' ? 'Drama 3 whisper' : 'KittenTTS 2';
    const child = spawn(bin, args, {
      stdio: 'pipe',
      windowsHide: true,
      ...(vox && {
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^LLAMA_/i.test(k))),
          LLAMA_API_KEY: vox.key,
        },
      }),
    });
    this.child = child;
    child.on('error', () => this.stop('cannot start worker'));
    child.stdin.on('error', () => this.stop('broken input'));
    child.once('close', () => {
      this.stop('worker exited');
      clearTimeout(this.force);
      if (worker === this) worker = undefined;
    });
    if (vox) {
      for (const input of [child.stdout, child.stderr]) {
        const log = createInterface({ input });
        log.on('error', () => this.stop('broken output'));
        log.on('line', (line) => {
          if (vox.ready(line)) this.sendVox(vox);
        });
      }
      return;
    }
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout });
    lines.on('error', () => this.stop('broken output'));
    lines.on('line', (line) => this.receive(line));
  }
  /** @param {VoxServer} vox */
  sendVox(vox) {
    const p = this.pending;
    if (!p) return;
    vox.render(p.request).then(
      (take) => {
        if (this.pending === p) this.finish(p, take);
      },
      () => {
        if (this.pending === p) this.stop('synthesis failed');
      }
    );
  }
  armIdle() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), this.keepAliveMs);
  }
  /** @param {Pending} p @param {Take} take */
  finish(p, take) {
    this.clear();
    this.armIdle();
    p.resolve(take);
  }
  // The single Kitten pipe returns requests in order. If a new reply
  // arrives during startup, only send the latest request. Once submitted,
  // drain the old response before sending anything else on that pipe.
  supersede() {
    this.pending?.reject(new Error(this.label + ': cancelled'));
    this.clear();
    if (this.vox) {
      this.vox.controller.abort();
      this.vox.controller = new AbortController();
    } else this.draining = this.rate !== 0;
  }
  /** @param {string} line */
  receive(line) {
    const p = this.pending;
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
        if (p) this.child.stdin.write(p.request);
      } else if (!p) {
        if (message.type !== 'progress') this.stop('unexpected worker response');
      } else if (message.type === 'chunk') {
        if (this.draining) return;
        const pcm = Buffer.from(message.pcm, 'base64');
        p.bytes += pcm.length;
        if (pcm.length % 2 || p.bytes > this.rate * 2 * 60) return this.stop('invalid PCM');
        p.chunks.push(pcm);
      } else if (message.type === 'end') {
        if (
          !this.draining &&
          (!p.bytes || message.stop !== 'complete' || message.samples * 2 !== p.bytes)
        )
          return this.stop('incomplete audio');
        if (this.draining) {
          this.draining = false;
          this.child.stdin.write(p.request);
        } else this.finish(p, { pcm: Buffer.concat(p.chunks), rate: this.rate });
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
    this.vox?.controller.abort();
    this.pending?.reject(new Error(this.label + ': ' + reason + ' (see docs/voice.md)'));
    this.clear();
    this.force = setTimeout(() => this.child.kill('SIGKILL'), 1000);
    this.child.kill();
  }
  /** Keep the old model as the sole worker until the OS confirms exit.
   * @param {number} ms
   */
  waitForClose(ms) {
    return new Promise((resolve, reject) => {
      const closed = () => {
        clearTimeout(timer);
        resolve(undefined);
      };
      const timer = setTimeout(
        () => {
          this.child.off('close', closed);
          reject(new Error(this.label + ': shutdown timeout'));
        },
        Math.min(ms, 5000)
      );
      this.child.once('close', closed);
    });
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
      if (this.vox?.port) this.sendVox(this.vox);
      else if (this.rate && !this.draining) this.child.stdin.write(request);
    });
  }
}

/** @type {Worker|undefined} */
let worker;
let generation = 0;
/** Load the selected conversation model while the agent is working.
 * No prompt or dummy utterance enters the worker. Never interrupt playback.
 * @param {{language:string,speech:string,progress?:{enabled:boolean}}} config */
export async function warmVoice(config) {
  if ((config.language !== 'en' && config.language !== 'zh') || worker?.pending) return;
  const zh = config.language === 'zh';
  const command = zh ? voxCommand() : workerCommand(config.speech, false);
  // A previous language or whisper model must release the GPU first.
  // A real request or a stop during shutdown supersedes this preload.
  if (worker && (worker.closed || worker.command.join('\0') !== command.join('\0'))) {
    const ticket = ++generation;
    worker.stop();
    if (worker) await worker.waitForClose(5000);
    if (ticket !== generation) return;
  }
  worker ??= new Worker(command, zh);
  worker.keepAliveMs = config.progress?.enabled ? progressIdleMs : idleMs;
  worker.armIdle();
}

/** Setup must not release its lock before the child exits. Normal daemon
 * interruptions stay nonblocking. @param {{wait?:boolean}} [options] */
export function stopEnglish(options) {
  generation++;
  worker?.stop();
  // The close handler clears worker. Register only if it hasn't fired yet.
  const child = worker?.child;
  if (options?.wait && child)
    return new Promise((resolve) => child.once('close', () => resolve(undefined)));
}

/**
 * @param {Pick<import('./config.js').VoiceConfig,'speech'|'synthTimeoutMs'> & {language?:string,progress?:{enabled:boolean},style?:object|null,device?:string|null}} config
 * @param {string} text @param {boolean} whisper @param {number|undefined} seed
 * @param {()=>boolean} alive
 * @param {boolean} [automatic] Automatic speech can use local tone and faster decoding.
 * @param {ReturnType<typeof import('./vox.js').mandarinMood>} [mood] Shared by all Mandarin takes of this job.
 * @returns {Promise<Take>}
 */
export async function englishTake(config, text, whisper, seed, alive, automatic = false, mood) {
  if (!alive()) throw Error('cancelled');
  // Both local voices can pronounce full-width digits as unrelated
  // symbols. Fold numeric glyphs only, leaving the displayed line intact.
  text = text.replace(/[０-９％＋－．℃℉]|(?<=°)[ＣＦ]/gu, (ch) => ch.normalize('NFKC'));
  const mandarin = config.language === 'zh';
  const autoStyle = automatic && config.style !== null;
  const input = mandarin ? voxInput(text, whisper, seed, autoStyle, mood) : null;
  const command = mandarin ? voxCommand() : workerCommand(config.speech, whisper, config.device);
  const ticket = ++generation;
  const kitten = !mandarin && !whisper;
  if (
    worker &&
    !worker.closed &&
    (kitten || mandarin) &&
    worker.pending &&
    worker.command.join('\0') === command.join('\0')
  ) {
    worker.supersede();
  } else if (
    worker &&
    (worker.closed || worker.pending || worker.command.join('\0') !== command.join('\0'))
  ) {
    worker.stop();
    if (worker) await worker.waitForClose(config.synthTimeoutMs);
    if (ticket !== generation || !alive()) throw Error('cancelled');
  }
  worker ??= new Worker(command, mandarin);
  worker.keepAliveMs = (kitten || mandarin) && config.progress?.enabled ? progressIdleMs : idleMs;
  if (input) return worker.render(input, config.synthTimeoutMs, alive);
  // Kitten can add or lose zeros on ungrouped large counts. Only
  // group ordinary quantities before a word, preserving codes and IDs.
  if (kitten && automatic)
    text = text.replace(/(?<![\w#.,-])[1-9]\d{4,11}(?=\s+[a-z])/gi, (n) =>
      Number(n).toLocaleString('en-US')
    );
  const emotion = kitten && autoStyle ? kittenEmotion(text) : null;
  const request = {
    type: 'synthesize',
    id: 'take',
    text: whisper ? '[whispers] ' + text : emotion ? '[' + emotion + '] ' + text : text,
    ...(emotion && { expressive: seed === undefined }),
    ...(kitten && automatic && seed === undefined && { fast: true }),
    voice: 'echan',
    seed: seed ?? (whisper ? 42 : 13),
  };
  const active = worker;
  const take = active.render(JSON.stringify(request) + '\n', config.synthTimeoutMs, alive);
  if (!active.draining) return take;
  try {
    return await take;
  } catch (error) {
    // Failure came from the discarded line. Retry only if this request
    // was never sent and has not itself been stopped or replaced.
    if (!active.draining || ticket !== generation || !alive()) throw error;
    return englishTake(config, text, whisper, seed, alive, automatic, mood);
  }
}

// The VoxCPM2 GGUF uses llama.cpp's /tts protocol. Each daemon owns
// one authenticated loopback server, started on the first Mandarin line.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { dataDir } from '../shared/paths.js';

export function managedServer() {
  return path.join(
    dataDir(),
    'voice-tools',
    'llama-b13494',
    process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
  );
}

/** @type {((s:string)=>string)|undefined} */
let toSimplified;
/** @param {string} text @returns {string} */
export function simplifyMandarin(text) {
  // Defer dictionary loading until zh speech or QA actually needs it.
  const convert = (toSimplified ??= createRequire(import.meta.url)('opencc-js/t2cn').Converter({
    from: 'tw',
    to: 'cn',
  }));
  return convert(text);
}

function serverPath() {
  if (process.env.ECHAN_VOX_SERVER) return process.env.ECHAN_VOX_SERVER;
  if (existsSync(managedServer())) return managedServer();
  const exe = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const root = path.join(os.homedir(), '.local', 'share', 'llama.cpp');
  if (existsSync(root)) {
    for (const dir of readdirSync(root)
      .filter((d) => /^b\d+$/.test(d))
      .sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))) {
      const candidate = path.join(root, dir, exe);
      if (existsSync(candidate)) return candidate;
    }
  }
  return exe;
}
export function voxCommand() {
  const dir = process.env.ECHAN_VOX_DIR || path.join(os.homedir(), 'Models', 'VoxCPM2');
  return [
    serverPath(),
    '-m',
    path.join(dir, 'VoxCPM2-BF16.gguf'),
    '-mm',
    path.join(dir, 'mmproj-VoxCPM2-BF16.gguf'),
    '-ngl',
    '99',
    '-c',
    '2048',
    '-np',
    '1',
    '--host',
    '127.0.0.1',
    '--port',
    '0',
    '--no-ui',
    '--no-slots',
  ];
}

/** Use the same reading of grouped numbers for mood selection and speech. @param {string} text */
const ungroup = (text) => text.replace(/(?<=\d),(?=\d{3}\b)/g, '');

const soft = '(甜美轻柔的少女音，微笑着，语气亲切自然，语速稍慢)';
const whisper = '(whispers with a cute, shy smile)';
/** Select a single mood from the words that will actually be spoken. @param {string} text */
export function mandarinMood(text) {
  // Match full-width counts before the individual synthesis requests fold digits.
  const line = ungroup(simplifyMandarin(text.normalize('NFKC')));
  if (/^(?:抱歉|对不起|很遗憾)|(?:失败了|出错了|没通过|没有通过)/.test(line)) return '有点担心';
  if (/^(?:咦|哇|没想到|真的吗)/.test(line)) return '轻轻惊讶';
  if (/辛苦了|休息一下|别担心|没关系|晚安|谢谢你/.test(line)) return '温柔地安慰';
  if (
    /^(?:我先|我来|我正在|正在|让我|我再)(?:帮你)?(?:看|检查|测试|确认|比较|想|试|查|找|跑|验证)/.test(
      line
    )
  )
    return '边思考边说';
  if (
    !/[?？没不未但只仅]|失败|错误|并非|是否|能否|如果|可能|假如|也许|部分/.test(line) &&
    !/(?<![\d.])0+(?!\d)|零\s*(?:项|个|条|次|场|测试|检查)/.test(line) &&
    /好消息|成功了|(?:都|全部|已经)通过|搞定了|完成啦/.test(line)
  )
    return '开心地微笑';
  return '面带微笑';
}

/**
 * @param {string} text @param {boolean} quiet @param {number|undefined} seed
 * @param {boolean} [autoStyle]
 * @param {ReturnType<typeof mandarinMood>} [mood]
 */
export function voxInput(text, quiet, seed, autoStyle = false, mood) {
  // Vox can drop a zero at a thousands separator or misread a
  // negative temperature. Leave punctuation between clauses intact.
  // Vox pronounces 零 reliably in years written with the ideographic zero.
  const line = ungroup(simplifyMandarin(text).replaceAll('〇', '零')).replace(
    /(?<!\w)[−-](\d+(?:\.\d+)?|\.\d+)\s*°\s*([cf])\b/gi,
    (_, n, unit) =>
      '负' + (n.startsWith('.') ? '0' + n : n) + (unit.toLowerCase() === 'c' ? '摄氏度' : '华氏度')
  );
  const direction = quiet
    ? whisper
    : autoStyle
      ? '(甜美轻柔的少女音，声音平稳，语速自然，' + (mood ?? mandarinMood(text)) + ')'
      : soft;
  return JSON.stringify({
    quiet,
    input: direction + line,
    seed: seed ?? (quiet ? 13 : 42),
    temperature: 0.85,
    n_predict: 256,
  });
}

export class VoxServer {
  key = randomUUID();
  controller = new AbortController();
  port = 0;
  /** @type {{air?: string, sugar?: string}} */
  speakers = {};
  /** @param {string} line */
  ready(line) {
    if (this.port) return false;
    const port = Number(/listening on http:\/\/(?:127\.0\.0\.1|localhost):(\d+)\b/.exec(line)?.[1]);
    if (!port || port > 65535) return false;
    this.port = port;
    return true;
  }
  /** @param {string} input */
  async render(input) {
    // Select per take so a whisper never changes the following reply.
    const { quiet, ...request } = JSON.parse(input);
    const name = quiet ? 'air' : 'sugar';
    const speaker = (this.speakers[name] ??= readFileSync(
      new URL(`./voices/echan-zh-${name}.wav`, import.meta.url),
      'base64'
    ));
    const response = await fetch('http://127.0.0.1:' + this.port + '/tts', {
      method: 'POST',
      redirect: 'error',
      signal: this.controller.signal,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.key },
      body: JSON.stringify({ ...request, speaker_ref_b64: speaker }),
    });
    if (!response.ok) throw Error('Vox synthesis failed');
    const b = Buffer.from(await response.arrayBuffer());
    // llama-server returns a non-streamed, mono 48 kHz / 16-bit PCM WAV.
    if (
      b.length <= 44 ||
      b.length > 44 + 48000 * 2 * 60 ||
      b.length % 2 ||
      b.toString('ascii', 0, 4) !== 'RIFF' ||
      b.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
      b.readUInt32LE(16) !== 16 ||
      b.readUInt16LE(20) !== 1 ||
      b.readUInt16LE(22) !== 1 ||
      b.readUInt32LE(24) !== 48000 ||
      b.readUInt16LE(34) !== 16 ||
      b.toString('ascii', 36, 40) !== 'data' ||
      b.readUInt32LE(40) !== b.length - 44
    )
      throw Error('Invalid Vox audio');
    return { pcm: b.subarray(44), rate: 48000 };
  }
}

#!/usr/bin/env node
/**
 * The Stop / PostToolUse / PostInvocation hook: shape the agent's final reply
 * (or optional intermediate progress notes), start say.js detached with it,
 * and exit at once. Silent and fail-open: it never prints (except `{}` when
 * invoked directly by agy with `--agy`), never starts the engine, and does
 * nothing while the engine is down.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findLastLine } from '../agents/input.js';
import { lastReplyFromTranscript } from '../agents/transcript.js';
import { redactSecrets } from '../agents/redact.js';
import { loadConfig } from './config.js';
import { toSpeech } from './speech.js';
import { engineUp } from './voice.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.join(DIR, 'state');
const PROGRESS_STATE_FILE = 'progress.json';

/**
 * @typedef {{
 *   event?: string,
 *   harness?: string,
 *   session?: string | null,
 *   raw?: {
 *     last_assistant_message?: unknown,
 *     transcript_path?: unknown,
 *     transcriptPath?: unknown,
 *     terminationReason?: unknown,
 *     hookEventName?: unknown,
 *     conversationId?: unknown,
 *     session_id?: unknown,
 *   },
 * }} HookInput
 * @typedef {{ requests: string[], reply?: string, harness: string, progress?: boolean }} Job
 * @typedef {{ id: string, text: string }} ProgressNote
 * @typedef {{ lastId?: string, lastAt?: number }} ProgressState
 */

/** @param {string} file */
function resolveAgyTranscript(file) {
  if (path.basename(file) === 'transcript.jsonl') {
    const full = path.join(path.dirname(file), 'transcript_full.jsonl');
    if (fs.existsSync(full)) return full;
  }
  return file;
}

/** @param {string} text */
const textHash = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);

/**
 * Read the last final assistant reply from an Antigravity (`agy`) transcript.
 * Prefers `transcript_full.jsonl` next to `transcript.jsonl` when present so
 * long replies are never truncated, and skips intermediate tool-calling steps.
 *
 * @param {unknown} file
 * @returns {string | null}
 */
export function lastReplyFromAgyTranscript(file) {
  if (typeof file !== 'string' || !file) return null;
  const entry = findLastLine(
    resolveAgyTranscript(file),
    (e) =>
      e?.type === 'PLANNER_RESPONSE' &&
      (!Array.isArray(e.tool_calls) || e.tool_calls.length === 0) &&
      typeof e.content === 'string' &&
      e.content.trim() !== ''
  );
  return typeof entry?.content === 'string' ? entry.content : null;
}

/**
 * Read the newest intermediate progress note (a `PLANNER_RESPONSE` that also
 * called tools) from an Antigravity (`agy`) transcript.
 *
 * @param {unknown} file
 * @returns {ProgressNote | null}
 */
export function lastProgressFromAgyTranscript(file) {
  if (typeof file !== 'string' || !file) return null;
  const entry = findLastLine(
    resolveAgyTranscript(file),
    (e) =>
      e?.type === 'PLANNER_RESPONSE' &&
      Array.isArray(e.tool_calls) &&
      e.tool_calls.length > 0 &&
      typeof e.content === 'string' &&
      e.content.trim() !== ''
  );
  if (typeof entry?.content !== 'string') return null;
  const id =
    entry.step_index !== undefined && entry.step_index !== null
      ? `step:${entry.step_index}`
      : `hash:${textHash(entry.content)}`;
  return { id, text: entry.content };
}

/** Bytes to read from the end of a Claude Code transcript. */
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;

/**
 * Parse the last `TRANSCRIPT_TAIL_BYTES` of a JSONL transcript.
 *
 * @param {string} file
 * @returns {any[]}
 */
function readTranscriptTail(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) return [];
  const start = Math.max(0, stat.size - TRANSCRIPT_TAIL_BYTES);
  const buffer = Buffer.alloc(stat.size - start);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buffer, 0, buffer.length, start);
  } finally {
    fs.closeSync(fd);
  }
  return buffer
    .toString('utf8')
    .split('\n')
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

/**
 * Read the newest assistant progress note (text emitted alongside a tool_use)
 * from a Claude Code JSONL transcript. Claude Code may write one assistant
 * message as several entries (one per content block), so entries are grouped
 * by `message.id`. Only the newest group counts: when it has no text, the hook
 * stays silent rather than speaking a note from an earlier message or turn.
 *
 * @param {unknown} file
 * @returns {ProgressNote | null}
 */
export function lastProgressFromClaudeTranscript(file) {
  if (typeof file !== 'string' || !file) return null;
  let entries;
  try {
    entries = readTranscriptTail(file);
  } catch {
    return null;
  }
  /** @type {unknown} */
  let groupId;
  /** @type {any[]} */
  let blocks = [];
  /** @type {string | null} */
  let textId = null;
  const note = () => {
    const text = blocks
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (!text || !blocks.some((b) => b?.type === 'tool_use')) return null;
    return {
      id: textId ? `uuid:${textId}` : `hash:${textHash(text)}`,
      text,
    };
  };
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.isSidechain) continue;
    if (entry?.type !== 'assistant' || !Array.isArray(entry.message?.content)) {
      continue;
    }
    const id = entry.message?.id ?? entry.uuid ?? null;
    if (blocks.length > 0 && id !== groupId) break; // only the newest message
    groupId = id;
    if (
      !textId &&
      typeof entry.uuid === 'string' &&
      entry.message.content.some(
        (/** @type {any} */ b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim()
      )
    ) {
      textId = entry.uuid;
    }
    blocks.unshift(...entry.message.content);
  }
  return note();
}

/**
 * The reply text for Stop events: `last_assistant_message` (Claude Code and
 * Codex), else in Claude Code the transcript's last assistant message, else in
 * Antigravity (`agy`) the transcript's last final `PLANNER_RESPONSE` on normal
 * completion.
 *
 * @param {HookInput} input
 * @param {(file: unknown) => string | null} readTranscript
 * @param {(file: unknown) => string | null} [readAgyTranscript]
 * @returns {string | null}
 */
export function replyOf(input, readTranscript, readAgyTranscript = lastReplyFromAgyTranscript) {
  const raw = input.raw ?? {};
  if (typeof raw.last_assistant_message === 'string') {
    return raw.last_assistant_message;
  }
  if (input.harness === 'claude') {
    return readTranscript(raw.transcript_path) ?? null;
  }
  if (input.harness === 'agy') {
    if (
      typeof raw.terminationReason === 'string' &&
      raw.terminationReason !== '' &&
      raw.terminationReason !== 'NO_TOOL_CALL'
    ) {
      return null;
    }
    return readAgyTranscript(raw.transcriptPath ?? raw.transcript_path) ?? null;
  }
  return null;
}

/**
 * The newest progress note for a PostToolUse / PostInvocation event.
 *
 * @param {HookInput} input
 * @param {{
 *   readClaude?: (file: unknown) => ProgressNote | null,
 *   readAgy?: (file: unknown) => ProgressNote | null,
 * }} [readers]
 * @returns {ProgressNote | null}
 */
export function progressOf(input, readers = {}) {
  const raw = input.raw ?? {};
  if (input.harness === 'agy') {
    return (readers.readAgy ?? lastProgressFromAgyTranscript)(
      raw.transcriptPath ?? raw.transcript_path
    );
  }
  if (input.harness === 'claude') {
    return (readers.readClaude ?? lastProgressFromClaudeTranscript)(raw.transcript_path);
  }
  return null;
}

const MAX_PLAY_MS = 10 * 60 * 1000;

/**
 * Fast, non-blocking check for whether say.js is currently running (pid alive),
 * capped by pid-file age so an OS-reused PID after a crash never mutes progress.
 *
 * @param {string} stateDir
 * @param {number} [now]
 * @returns {boolean}
 */
export function isSayRunning(stateDir, now = Date.now()) {
  try {
    const file = path.join(stateDir, 'say.pid');
    if (now - fs.statSync(file).mtimeMs > MAX_PLAY_MS) return false;
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Number.isInteger(rec?.pid) || rec.pid <= 0) return false;
    process.kill(rec.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} stateDir
 * @returns {ProgressState}
 */
function readProgressState(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, PROGRESS_STATE_FILE), 'utf8'));
  } catch {
    return {};
  }
}

/**
 * @param {string} stateDir
 * @param {ProgressState} state
 */
function writeProgressState(stateDir, state) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, PROGRESS_STATE_FILE), JSON.stringify(state));
}

/**
 * @param {HookInput} input the plugin's stop event
 * @param {{ maxChars: number, chunkChars: number, port: number }} config
 * @param {{
 *   up: (port: number) => Promise<boolean>,
 *   start: (job: Job) => void,
 *   env: NodeJS.ProcessEnv,
 *   readTranscript?: (file: unknown) => string | null,
 *   readAgyTranscript?: (file: unknown) => string | null,
 * }} deps
 * @returns {Promise<{ spoken: boolean, reason?: string }>}
 */
export async function handleStop(input, config, deps) {
  if (deps.env.KYOTEN_VOICE_TAGGER === '1') {
    return { spoken: false, reason: 'tagger call' };
  }
  if (!(await deps.up(config.port))) {
    return { spoken: false, reason: 'engine down' };
  }
  const reply = replyOf(
    input,
    deps.readTranscript ?? lastReplyFromTranscript,
    deps.readAgyTranscript ?? lastReplyFromAgyTranscript
  );
  if (!reply) return { spoken: false, reason: 'no reply' };
  const requests = toSpeech(reply, config);
  if (requests.length === 0) return { spoken: false, reason: 'nothing to speak' };
  deps.start({
    requests,
    reply: redactSecrets(reply),
    harness: input.harness ?? 'claude',
  });
  return { spoken: true };
}

/**
 * Speak an intermediate progress note emitted before tool calls, with
 * deduplication (per step/message id), cooldown, and skip-while-playing so
 * rapid tool loops never overlap or cut each other off. Uses the fast direct
 * path (no LLM summary) so Jev + Drama speak while tools run.
 *
 * @param {HookInput} input
 * @param {{
 *   chunkChars: number,
 *   port: number,
 *   jev?: boolean,
 *   progress?: { enabled: boolean, cooldownMs: number, skipWhilePlaying: boolean, maxChars: number },
 * }} config
 * @param {{
 *   up: (port: number) => Promise<boolean>,
 *   start: (job: Job) => void,
 *   env: NodeJS.ProcessEnv,
 *   now?: () => number,
 *   isPlaying?: () => boolean,
 *   readState?: () => ProgressState,
 *   writeState?: (s: ProgressState) => void,
 *   readClaudeProgress?: (file: unknown) => ProgressNote | null,
 *   readAgyProgress?: (file: unknown) => ProgressNote | null,
 * }} deps
 * @returns {Promise<{ spoken: boolean, reason?: string }>}
 */
export async function handleProgress(input, config, deps) {
  const prog = config.progress;
  if (!prog?.enabled) return { spoken: false, reason: 'progress disabled' };
  if (deps.env.KYOTEN_VOICE_TAGGER === '1') {
    return { spoken: false, reason: 'tagger call' };
  }
  const isPlaying = deps.isPlaying ?? (() => isSayRunning(STATE_DIR));
  if (prog.skipWhilePlaying && isPlaying()) {
    return { spoken: false, reason: 'already playing' };
  }
  const now = (deps.now ?? Date.now)();
  const readState = deps.readState ?? (() => readProgressState(STATE_DIR));
  const writeState = deps.writeState ?? ((s) => writeProgressState(STATE_DIR, s));
  const prev = readState();
  if (typeof prev.lastAt === 'number' && now - prev.lastAt < prog.cooldownMs) {
    return { spoken: false, reason: 'cooldown' };
  }
  const note = progressOf(input, {
    readClaude: deps.readClaudeProgress,
    readAgy: deps.readAgyProgress,
  });
  if (!note) return { spoken: false, reason: 'no progress note' };
  const session = input.session ?? String(input.raw?.conversationId ?? input.raw?.session_id ?? '');
  const key = session ? `${session}:${note.id}` : note.id;
  if (prev.lastId === key) return { spoken: false, reason: 'already spoken' };
  const requests = toSpeech(note.text, {
    maxChars: prog.maxChars,
    chunkChars: config.chunkChars,
  });
  if (requests.length === 0) return { spoken: false, reason: 'nothing to speak' };
  // Claim before the network await to narrow parallel PostToolUse races.
  writeState({ lastId: key, lastAt: now });
  if (!(await deps.up(config.port))) {
    return { spoken: false, reason: 'engine down' };
  }
  deps.start({
    requests,
    ...(config.jev === false ? { reply: redactSecrets(note.text) } : {}),
    harness: input.harness ?? 'claude',
    progress: true,
  });
  return { spoken: true };
}

/**
 * Route an incoming hook payload to either `handleProgress` (PostToolUse /
 * PostInvocation) or `handleStop` (Stop).
 *
 * @param {HookInput} input
 * @param {import('./config.js').VoiceConfig} config
 * @param {Parameters<typeof handleStop>[2] & Parameters<typeof handleProgress>[2]} deps
 */
export function handleEvent(input, config, deps) {
  const event = input.event ?? '';
  if (
    event === 'post_tool' ||
    event === 'progress' ||
    input.raw?.hookEventName === 'PostToolUse' ||
    input.raw?.hookEventName === 'PostInvocation'
  ) {
    return handleProgress(input, config, deps);
  }
  return handleStop(input, config, deps);
}

/**
 * Write the job to a private temp file (no reply text in argv) and start
 * say.js detached, so the hook can exit while the reply is spoken.
 *
 * @param {Job} job
 */
/* c8 ignore start -- process entry point: spawns say.js; covered by a real session (plan step 5) */
function startSay(job) {
  const file = path.join(os.tmpdir(), `kyoten-voice-${crypto.randomUUID()}.json`);
  fs.writeFileSync(file, JSON.stringify(job), { mode: 0o600 });
  const child = spawn(process.execPath, [path.join(DIR, 'say.js'), file], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

async function main() {
  const directAgy = process.argv.includes('--agy');
  try {
    let text = '';
    for await (const chunk of process.stdin) text += chunk;
    const parsed = JSON.parse(text || '{}');
    const input = directAgy
      ? {
          event:
            parsed.hookEventName === 'PostInvocation' || parsed.hookEventName === 'PostToolUse'
              ? 'progress'
              : 'stop',
          harness: 'agy',
          session: parsed.conversationId ?? null,
          raw: parsed,
        }
      : parsed;
    await handleEvent(input, loadConfig(DIR), {
      up: engineUp,
      start: startSay,
      env: process.env,
    });
  } finally {
    if (directAgy) process.stdout.write('{}');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    // fail open; with --agy, main() already wrote {} in its finally block
  });
}
/* c8 ignore stop */

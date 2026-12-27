/**
 * kyoten-voice's reply rules, run by the echan daemon on each hook event: find the agent's final
 * reply (or an intermediate progress note) and turn it into a speech job. Never starts the
 * engine, and does nothing while the engine is down.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { findLastLine } from '../agents/input.js';
import { lastReplyFromTranscript, readTranscriptTail } from '../agents/transcript.js';
import { redactReply, toSpeech } from './speech.js';

/**
 * @typedef {{
 *   event?: string,
 *   harness?: string,
 *   writerId?: string,
 *   session?: string | null,
 *   progressNote?: ProgressNote | null,
 *   raw?: {
 *     last_assistant_message?: unknown,
 *     dsh_model?: unknown,
 *     dsh_native?: boolean,
 *     transcript_path?: unknown,
 *     transcriptPath?: unknown,
 *     turn_id?: unknown,
 *     agent_id?: unknown,
 *     terminationReason?: unknown,
 *     conversationId?: unknown,
 *     session_id?: unknown,
 *   },
 * }} HookInput
 * @typedef {{ requests: string[], reply?: string, clean?: boolean, harness: string, progress?: boolean, tags?: (string | null)[], cue?: string | null }} Job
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
export const textHash = (text) =>
  crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);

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
  if (typeof file !== 'string' || !path.isAbsolute(file) || !file.endsWith('.jsonl')) return null;
  const entries = readTranscriptTail(file);
  if (!entries) return null;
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

/** @param {unknown} file @param {unknown} turnId @returns {ProgressNote | null} */
function lastProgressFromCodexTranscript(file, turnId) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !file.endsWith('.jsonl')) return null;
  if (typeof turnId !== 'string' || !turnId) return null;

  // Completed items carry the turn ID even when the Bash hook comes from a nested tool call.
  const latest = readTranscriptTail(file)?.findLast((entry) => {
    if (entry?.type !== 'event_msg') return false;
    const event = entry.payload;
    return (
      event?.type === 'task_started' ||
      event?.type === 'task_complete' ||
      (event?.type === 'item_completed' &&
        (event.item?.type === 'AgentMessage' || event.item?.type === 'UserMessage'))
    );
  })?.payload;
  if (latest?.turn_id !== turnId) return null;
  const item = latest.item;
  if (item?.type !== 'AgentMessage' || item.phase !== 'commentary') return null;
  if (typeof item.id !== 'string' || !Array.isArray(item.content)) return null;
  const text = item.content
    .filter((/** @type {any} */ block) => block?.type === 'Text' && typeof block.text === 'string')
    .map((/** @type {any} */ block) => block.text)
    .join('\n')
    .trim();
  return text ? { id: `turn:${turnId}:message:${item.id}`, text } : null;
}

/**
 * The reply text for Stop events: `last_assistant_message` (Claude Code and
 * Codex), else in Claude Code the transcript's last assistant message, else in
 * Antigravity (`agy`) the transcript's last final `PLANNER_RESPONSE` on normal
 * completion.
 *
 * @param {HookInput} input
 * @returns {string | null}
 */
export function replyOf(input) {
  const raw = input.raw ?? {};
  if (typeof raw.last_assistant_message === 'string') {
    return raw.last_assistant_message;
  }
  if (input.harness === 'claude' || input.harness === 'dscc') {
    return lastReplyFromTranscript(raw.transcript_path);
  }
  if (input.harness === 'agy') {
    if (
      typeof raw.terminationReason === 'string' &&
      raw.terminationReason !== '' &&
      raw.terminationReason !== 'NO_TOOL_CALL'
    ) {
      return null;
    }
    return lastReplyFromAgyTranscript(raw.transcriptPath ?? raw.transcript_path);
  }
  return null;
}

/**
 * The assistant text the DSH Claude-hooks bridge attaches to a PostToolUse
 * payload: the message that requested the tool call. Read from the payload
 * because DSH gives hooks no transcript.
 *
 * @param {Record<string, any>} raw
 * @returns {ProgressNote | null}
 */
function lastProgressFromDshPayload(raw) {
  if (typeof raw.last_assistant_message !== 'string') return null;
  const text = raw.last_assistant_message.trim();
  return text ? { id: `hash:${textHash(text)}`, text } : null;
}

/**
 * The newest progress note for a PostToolUse / PostInvocation event.
 *
 * @param {HookInput} input
 * @returns {ProgressNote | null}
 */
export function progressOf(input) {
  const raw = input.raw ?? {};
  if (input.harness === 'agy') {
    return lastProgressFromAgyTranscript(raw.transcriptPath ?? raw.transcript_path);
  }
  if (input.harness === 'claude' || input.harness === 'dscc')
    return lastProgressFromClaudeTranscript(raw.transcript_path);
  if (input.harness === 'codex') {
    return lastProgressFromCodexTranscript(raw.transcript_path, raw.turn_id);
  }
  if (input.harness === 'dsh') return lastProgressFromDshPayload(raw);
  return null;
}

/**
 * @param {HookInput} input the plugin's stop event
 * @param {{ maxChars: number, chunkChars: number, port: number, language?: import("./config.js").VoiceLanguage }} config
 * @param {{
 *   up: (port: number) => Promise<boolean>,
 *   start: (job: Job) => void,
 * }} deps
 * @returns {Promise<{ spoken: boolean, reason?: string }>}
 */
export async function handleStop(input, config, deps) {
  if (!(await deps.up(config.port))) {
    return { spoken: false, reason: 'engine down' };
  }
  const reply = replyOf(input);
  if (!reply) return { spoken: false, reason: 'no reply' };
  const redacted = redactReply(reply, config.language === 'en' || config.language === 'zh');
  const clean = redacted === reply;
  const requests = toSpeech(reply, config, { clean });
  if (requests.length === 0) return { spoken: false, reason: 'nothing to speak' };
  deps.start({
    requests,
    reply: redacted,
    clean,
    harness: input.harness ?? 'claude',
  });
  return { spoken: true };
}

/**
 * Evaluates whether a progress note is eligible to emit (enabled, not playing, cooldown, note
 * present, not already spoken for this session, non-empty shaped requests). Pure with respect to
 * dedupe state and engine availability so callers can route to voice or dialogue box.
 *
 * @param {HookInput} input
 * @param {{
 *   chunkChars: number,
 *   language?: import("./config.js").VoiceLanguage,
 *   progress?: { enabled: boolean, cooldownMs: number, skipWhilePlaying: boolean, maxChars: number },
 * }} config
 * @param {{
 *   isPlaying: () => boolean,
 *   readState: () => ProgressState,
 * }} deps
 * @returns {{ ok: true, key: string, now: number, note: ProgressNote, requests: string[], redacted: string, clean: boolean } | { ok: false, reason: string }}
 */
export function selectProgress(input, config, deps) {
  const prog = config.progress;
  if (!prog?.enabled) return { ok: false, reason: 'progress disabled' };
  if (prog.skipWhilePlaying && deps.isPlaying()) {
    return { ok: false, reason: 'already playing' };
  }
  const now = Date.now();
  const prev = deps.readState();
  if (typeof prev.lastAt === 'number' && now - prev.lastAt < prog.cooldownMs) {
    return { ok: false, reason: 'cooldown' };
  }
  const note = input.progressNote === undefined ? progressOf(input) : input.progressNote;
  if (!note) return { ok: false, reason: 'no progress note' };
  const session = input.session ?? String(input.raw?.conversationId ?? input.raw?.session_id ?? '');
  const key = session ? `${session}:${note.id}` : note.id;
  if (prev.lastId === key) return { ok: false, reason: 'already spoken' };
  const redacted = redactReply(note.text, config.language === 'en' || config.language === 'zh');
  const clean = redacted === note.text;
  const requests = toSpeech(
    note.text,
    {
      maxChars: prog.maxChars,
      chunkChars: config.chunkChars,
      language: config.language,
    },
    { clean }
  );
  if (requests.length === 0) return { ok: false, reason: 'nothing to speak' };
  return { ok: true, key, now, note, requests, redacted, clean };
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
 *   isPlaying: () => boolean,
 *   readState: () => ProgressState,
 *   writeState: (s: Required<ProgressState>) => void,
 * }} deps
 * @returns {Promise<{ spoken: boolean, reason?: string }>}
 */
export async function handleProgress(input, config, deps) {
  const picked = selectProgress(input, config, deps);
  if (!picked.ok) return { spoken: false, reason: picked.reason };
  // Claim before the network await to narrow parallel PostToolUse races.
  deps.writeState({ lastId: picked.key, lastAt: picked.now });
  if (!(await deps.up(config.port))) {
    return { spoken: false, reason: 'engine down' };
  }
  deps.start({
    requests: picked.requests,
    ...(config.jev === false ? { reply: picked.redacted, clean: picked.clean } : {}),
    harness: input.harness ?? 'claude',
    progress: true,
  });
  return { spoken: true };
}

/**
 * Route a hook event to `handleProgress` (post_tool) or `handleStop` (stop).
 *
 * @param {HookInput} input
 * @param {import('./config.js').VoiceConfig} config
 * @param {Parameters<typeof handleStop>[2] & Parameters<typeof handleProgress>[2]} deps
 */
export function handleEvent(input, config, deps) {
  return input.event === 'post_tool'
    ? handleProgress(input, config, deps)
    : handleStop(input, config, deps);
}

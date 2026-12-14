// Reading a JSONL transcript's tail, and the last assistant reply in a Claude Code transcript
// (ported from kyoten utils/memory/language_guard.js, kyoten 5e391b7, reader only).
import fs from 'node:fs';
import path from 'node:path';

/** How much of the transcript's end is read. */
export const TRANSCRIPT_TAIL_BYTES = 512 * 1024;

/** @param {unknown} block */
const blockText = (block) =>
  /** @type {any} */ (block)?.type === 'text'
    ? String(/** @type {any} */ (block).text ?? '')
    : null;

/**
 * The JSON entries in the last TRANSCRIPT_TAIL_BYTES of a transcript, oldest first; lines that
 * are not JSON (a cut first line, a half-written last one) are skipped. Null when the file is not
 * a regular file or cannot be read.
 *
 * @param {string} file
 * @returns {any[] | null}
 */
export function readTranscriptTail(file) {
  let text;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return null;
    const start = Math.max(0, stat.size - TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(stat.size - start);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buffer, 0, buffer.length, start);
    } finally {
      fs.closeSync(fd);
    }
    text = buffer.toString('utf8');
  } catch {
    return null;
  }
  return text.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

/**
 * The last assistant reply in a Claude Code transcript: the text blocks of
 * the last main-thread assistant message (one message may span several
 * entries). Null when the path is not an absolute `.jsonl` regular file, or
 * when that message has no text or a user entry comes after it: an earlier
 * message, possibly from the previous turn, is never taken instead.
 *
 * @param {unknown} file the Stop input's transcript_path
 * @returns {string | null}
 */
export function lastReplyFromTranscript(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !file.endsWith('.jsonl')) {
    return null;
  }
  const entries = readTranscriptTail(file);
  if (!entries) return null;
  /** @type {string[]} */
  const parts = [];
  /** @type {unknown} */
  let id;
  let seen = false;
  for (const entry of entries.reverse()) {
    if (entry?.isSidechain) continue;
    if (entry?.type === 'user') break;
    if (entry?.type !== 'assistant') continue;
    if (seen && entry.message?.id !== id) break;
    seen = true;
    id = entry.message?.id;
    const content = entry.message?.content;
    const texts = (Array.isArray(content) ? content : [])
      .map(blockText)
      .filter((part) => part !== null);
    if (texts.length > 0) parts.unshift(texts.join('\n'));
  }
  return parts.length > 0 ? parts.join('\n') : null;
}

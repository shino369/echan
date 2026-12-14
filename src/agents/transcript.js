// The last assistant reply in a Claude Code transcript. Ported from kyoten
// utils/memory/language_guard.js (kyoten 5e391b7), reader only.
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
  /** @type {string[]} */
  const parts = [];
  /** @type {unknown} */
  let id;
  let seen = false;
  for (const line of text.split('\n').reverse()) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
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

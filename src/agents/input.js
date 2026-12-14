/**
 * The harnesses a hook can run under (Claude Code, Codex, DSH, Antigravity CLI `agy`), and a
 * reader for the newest matching line of a JSONL transcript.
 */
import fs from 'node:fs';
import path from 'node:path';

export const HARNESSES = /** @type {const} */ (['claude', 'codex', 'dsh', 'agy']);
/** Bytes read per step when scanning a transcript from its end. */
export const TAIL_CHUNK_BYTES = 256 * 1024;
/** Maximum total bytes scanned from the tail of a transcript file. */
export const MAX_SCAN_BYTES = 4 * 1024 * 1024;

/**
 * The newest JSON line of a file that `match` accepts, scanning from the end
 * a chunk at a time (transcripts grow to tens of MB). Lines that are not
 * JSON, such as one still being written, are skipped. Null when nothing
 * matches or the file cannot be read.
 *
 * @param {string} file
 * @param {(entry: any) => boolean} match
 * @returns {any}
 */
export function findLastLine(file, match) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !file.endsWith('.jsonl')) return null;
  let fd;
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    fd = fs.openSync(file, 'r');
    const totalSize = fs.fstatSync(fd).size;
    let position = totalSize;
    const stopAt = Math.max(0, totalSize - MAX_SCAN_BYTES);
    let rest = Buffer.alloc(0);
    while (position > stopAt) {
      const size = Math.min(TAIL_CHUNK_BYTES, position - stopAt);
      position -= size;
      const chunk = Buffer.alloc(size);
      fs.readSync(fd, chunk, 0, size, position);
      const data = Buffer.concat([chunk, rest]);
      let start = 0;
      if (position > 0) {
        // Bytes before the first newline may be the end of a line that
        // starts in an earlier chunk: carry them over unparsed.
        const newline = data.indexOf(10);
        if (newline === -1) {
          rest = data;
          continue;
        }
        rest = data.subarray(0, newline);
        start = newline + 1;
      }
      const lines = data.subarray(start).toString('utf-8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const found = parse(lines[i]);
        if (found !== undefined && match(found)) return found;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * @param {string} line
 * @returns {unknown} the parsed value, or undefined
 */
function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

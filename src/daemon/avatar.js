// What the avatar does without a voice: tool events become hook reactions, and a reply becomes
// one or two short dialogue-box lines with the cue of each line's voice tag. Long replies go
// through the writer (the same low-tier model call as the spoken rewrite, with a bubble-sized
// limit); short ones are cut by the rules, with no model call.
import { englishProse, toSpeech } from '../voice/speech.js';
import { spokenParts } from '../voice/spoken.js';
import { rulesTag } from '../voice/tag.js';

export const BUBBLE_CHARS = 80;
const BUBBLE_LINES = 2;

/**
 * The app's hook event for a daemon event. A failed tool call is `post_tool_error`.
 * @param {import('./events.js').DaemonEvent} input
 * @returns {'pre_tool' | 'post_tool' | 'post_tool_error' | 'approval' | 'stop'}
 */
export function toolHook(input) {
  if (input.event === 'pre_tool' || input.event === 'stop' || input.event === 'approval')
    return input.event;
  const raw = /** @type {Record<string, any>} */ (input.raw ?? {});
  const r = raw.tool_response;
  const code = r?.exit_code ?? r?.exitCode;
  const failed =
    r?.is_error === true ||
    r?.success === false ||
    (typeof code === 'number' && code !== 0) ||
    Boolean(raw.error);
  return failed ? 'post_tool_error' : 'post_tool';
}

/**
 * @typedef {{ text: string, tag: string | null }} Line
 */

/**
 * @param {string} reply
 * @param {import('../voice/config.js').VoiceConfig} config
 * @param {{ harness: string, log: (line: string) => void, parts?: typeof spokenParts, progress?: boolean, clean?: boolean }} deps
 *   `clean`: `redactSecrets(reply)` already returned `reply`
 * @returns {Promise<Line[]>}
 */
export async function bubbleLines(reply, config, deps) {
  const clean = deps.clean === true;
  const requests = toSpeech(reply, config, { clean });
  if (requests.length === 0) return [];
  const style = config.english && englishProse(requests.join(' ')) ? null : config.style;
  if (!deps.progress && style && requests.join('').length > BUBBLE_CHARS) {
    const [first] = (deps.parts ?? spokenParts)(
      reply,
      {
        ...config,
        style,
        speak: 'summary',
        spoken: { ...config.spoken, maxChars: BUBBLE_CHARS, minChars: BUBBLE_CHARS },
      },
      { harness: deps.harness, log: deps.log, clean }
    );
    const part = await first;
    return part.requests
      .slice(0, BUBBLE_LINES)
      .map((text, i) => ({ text, tag: part.tags[i] ?? rulesTag(text, style) }));
  }
  /** @type {Line[]} */
  const lines = [];
  let total = 0;
  for (const text of requests) {
    if (lines.length === BUBBLE_LINES || (lines.length > 0 && total + text.length > BUBBLE_CHARS))
      break;
    lines.push({ text, tag: style ? rulesTag(text, style) : null });
    total += text.length;
  }
  return lines;
}

/** Seconds a line stays up: time to read it, 2 to 8 s. @param {string} text */
export const lineSeconds = (text) => Math.min(8, Math.max(2, 1.5 + text.length * 0.12));

/**
 * Shows the lines one after another, each with its tag's cue.
 * @param {Line[]} lines
 * @param {{
 *   send: (command: Record<string, unknown>) => Promise<boolean>,
 *   isAlive: () => boolean,
 *   sleep?: (ms: number) => Promise<void>,
 * }} deps
 */
export async function showLines(
  lines,
  { send, isAlive, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }
) {
  for (const line of lines) {
    if (!isAlive()) return;
    const seconds = lineSeconds(line.text);
    await send({ text: line.text.slice(0, 200), for: seconds, ...(line.tag && { tag: line.tag }) });
    await sleep(seconds * 1000);
  }
}

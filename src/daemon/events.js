// What the thin hook sends (`{ harness, event?, payload }`) turned into the hook input the voice
// code reads. kyoten's dispatcher payload (`{ event, harness, session, raw }`) passes as is.
import { HARNESSES } from '../agents/input.js';

export const EVENTS = /** @type {const} */ (['stop', 'post_tool', 'pre_tool', 'approval']);

/** Each CLI's own hook names (Claude Code, Codex, dsh, agy). */
const NATIVE = /** @type {Record<string, (typeof EVENTS)[number]>} */ ({
  Stop: 'stop',
  PostToolUse: 'post_tool',
  PostInvocation: 'post_tool',
  PreToolUse: 'pre_tool',
  PreInvocation: 'pre_tool',
  PermissionRequest: 'approval',
});

/**
 * @typedef {import('../voice/hook.js').HookInput & { event: (typeof EVENTS)[number] }} DaemonEvent
 */

/** @param {unknown} v @returns {v is Record<string, any>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {unknown} v @returns {v is (typeof EVENTS)[number]} */
const isEvent = (v) => EVENTS.includes(/** @type {any} */ (v));

/** @param {unknown} v @returns {v is (typeof HARNESSES)[number]} */
const isHarness = (v) => HARNESSES.includes(/** @type {any} */ (v));

/**
 * @param {unknown} body
 * @returns {DaemonEvent | null} null when the body is not a hook event
 */
export function toHookInput(body) {
  if (!isObject(body) || !isObject(body.payload)) return null;
  const payload = body.payload;
  // Only the outer envelope carries the private writer ID.
  const writer = typeof body.writerId === 'string' ? { writerId: body.writerId } : {};
  const claude = { harness: body.dscc === true ? 'dscc' : 'claude' };
  // kyoten's dispatcher already normalized the event and the harness.
  if (isEvent(payload.event) && isHarness(payload.harness) && isObject(payload.raw)) {
    return {
      event: payload.event,
      ...writer,
      ...(payload.harness === 'claude' ? claude : { harness: payload.harness }),
      session: typeof payload.session === 'string' ? payload.session : null,
      raw: payload.raw,
    };
  }
  const source = isHarness(body.harness) ? body.harness : 'claude';
  // Standalone DSH reuses the installed Claude command. Older bridges
  // supply an empty transcript path instead of a model route.
  const bridge =
    Object.hasOwn(payload, 'dsh_model') ||
    (payload.transcript_path === '' && typeof payload.last_assistant_message === 'string');
  const harness = source === 'claude' && bridge ? 'dsh' : source;
  const name = payload.hook_event_name ?? payload.hookEventName;
  const native = typeof name === 'string' && Object.hasOwn(NATIVE, name) ? NATIVE[name] : null;
  // agy names its end-of-turn hook differently across versions; kyoten-voice treated every
  // non-progress agy call as the end of the turn.
  const event = isEvent(body.event) ? body.event : (native ?? (harness === 'agy' ? 'stop' : null));
  if (!event) return null;
  const session = payload.session_id ?? payload.conversationId;
  return {
    event,
    ...writer,
    ...(harness === 'claude' ? claude : { harness }),
    session: typeof session === 'string' ? session : null,
    raw: payload,
  };
}

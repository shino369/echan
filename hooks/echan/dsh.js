// Cordis plugin for stock DeepSeek Harness. The Claude bridge has no transcript.
import { dataDir, deliver, switches } from './hook.js';

export const name = 'echan-dsh';

/**
 * @typedef {{header:{id:string,origin?:string}}} Session
 * @typedef {{toolName?:unknown, agent?:{session?:{id?:unknown}}}} ApprovalRequest
 * @typedef {{
 *   (name:'session/event', fn:(session:Session, event:{type:string,data:Record<string,any>})=>void): void,
 *   (name:'approval/request', fn:(request:ApprovalRequest, next:()=>Promise<unknown>)=>unknown, options?:{prepend?:boolean}): void,
 * }} ContextOn
 * @typedef {{get:(key:'profileContext')=>{name:string}|undefined, on: ContextOn}} Context
 * @typedef {{harness:'dsh', event:'stop'|'post_tool'|'pre_tool'|'approval', payload:Record<string,unknown>}} Body
 */

/** @param {Context} ctx @param {(body:Body)=>void} send */
export function observe(ctx, send) {
  const profile = ctx.get('profileContext')?.name;
  /** @type {WeakMap<Session,{turn:number,step:number,text:string,calls:string[],provider:string,model:string}>} */
  const replies = new WeakMap();
  ctx.on('session/event', (session, { type, data }) => {
    const { id, origin } = session.header;
    if (origin === 'subagent' || origin === 'side') return;
    if (type === 'assistant/message') {
      const { content, source } = data.message;
      /** @type {{type:string,text?:string,id?:string}[]} */
      const blocks = content;
      replies.set(session, {
        turn: data.turn,
        step: data.step,
        text: data.interrupted
          ? ''
          : blocks
              .filter((b) => b.type === 'text')
              .map((b) => b.text)
              .join(''),
        calls: blocks.flatMap((b) => (b.type === 'tool-call' && b.id ? [b.id] : [])),
        provider: source.provider,
        model: source.model,
      });
      return;
    }
    if (type !== 'turn/end' && type !== 'tool/result' && type !== 'tool/call') return;
    const reply = replies.get(session);
    const payload = { session_id: id, dsh_native: true };
    if (type === 'tool/call') {
      send({ harness: 'dsh', event: 'pre_tool', payload });
      return;
    }
    const current = reply !== undefined && reply.turn === data.turn && !!reply.text.trim();
    const stop = type === 'turn/end';
    if (stop) {
      replies.delete(session);
      if (!current || reply.calls.length || data.reason.kind !== 'completed') return;
    } else {
      Object.assign(payload, { tool_response: { is_error: data.message.isError === true } });
    }
    if (
      current &&
      (stop || (reply.step === data.step && reply.calls.includes(data.message.toolCallId)))
    ) {
      Object.assign(payload, {
        last_assistant_message: reply.text,
        dsh_model: { profile, provider: reply.provider, model: reply.model },
      });
    }
    send({ harness: 'dsh', event: stop ? 'stop' : 'post_tool', payload });
  });

  // DSH asks its answerers to allow a tool call through this waterfall event.
  // Announce it and always delegate, so the normal approval prompt stays.
  // Prepend because an answerer (such as the web UI) registered earlier would
  // otherwise claim the request without calling next(), and we would never run.
  ctx.on(
    'approval/request',
    (request, next) => {
      const sessionId = request?.agent?.session?.id;
      const toolName = request?.toolName;
      try {
        send({
          harness: 'dsh',
          event: 'approval',
          payload: {
            ...(typeof sessionId === 'string' && { session_id: sessionId }),
            ...(typeof toolName === 'string' && toolName && { tool_name: toolName }),
          },
        });
      } catch {
        // fail open like the CLI hook
      }
      return next();
    },
    { prepend: true }
  );
}

/** @param {Context} ctx */
export function apply(ctx) {
  const env = process.env;
  if (env.KYOTEN_VOICE_TAGGER === '1') return;
  const dir = dataDir();
  observe(ctx, (body) => {
    const on = switches(dir);
    if (on.voice || on.avatar)
      void deliver(body, { dir, env, on }).catch(() => {
        /* fail open like the CLI hook */
      });
  });
}

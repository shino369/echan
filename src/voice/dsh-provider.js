// Loaded by DSH as a one-shot Cordis plugin. DSH owns provider configuration,
// authentication and protocol selection. No agent, session or tools are needed.

/**
 * @typedef {{provider: string, model: string}} Main
 * @typedef {{main: Main, model?: string, prompt: string, deadline: number}} Request
 * @typedef {{
 *   listModels: (provider: string) => Promise<{id: string}[]>,
 *   stream: (options: object) => AsyncIterable<{type:string, text?:string, reason?:{kind:string}}>
 * }} Llm
 */

/** @param {Llm} llm @param {Main} main @param {string} wanted */
async function resolveOverride(llm, main, wanted) {
  const ids = (await llm.listModels(main.provider)).map((row) => row.id);
  if (ids.includes(wanted)) return wanted;
  const matches = ids.filter((id) => id.toLowerCase().endsWith('-' + wanted.toLowerCase()));
  return matches.length === 1 ? matches[0] : main.model;
}

/** @param {Llm} llm @param {Request} request */
export async function complete(llm, { main, model, prompt, deadline }) {
  /** @param {string} id @param {AbortSignal} [signal] */
  async function ask(id, signal) {
    const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }];
    let text = '';
    for await (const chunk of llm.stream({
      provider: main.provider,
      model: id,
      messages,
      signal,
    })) {
      if (chunk.type === 'text-delta') text += chunk.text;
      if (chunk.type === 'finish' && chunk.reason?.kind === 'stop' && text.trim()) return text;
    }
    throw new Error('DSH summary did not finish');
  }
  // Discovery has no cancellation parameter. Share half the remaining time
  // with the override, reserving the other half for the original model.
  const remaining = deadline - Date.now();
  if (typeof model === 'string' && model.trim() && model !== main.model && remaining > 0) {
    const controller = new AbortController();
    const expired = Promise.withResolvers();
    const timer = setTimeout(() => {
      controller.abort();
      expired.reject(new Error('DSH override timed out'));
    }, remaining / 2);
    try {
      const selected = await Promise.race([resolveOverride(llm, main, model), expired.promise]);
      if (selected !== main.model)
        return await Promise.race([ask(selected, controller.signal), expired.promise]);
    } catch {
      // Discovery or inference may fail even for a listed model. Use the original route once.
    } finally {
      clearTimeout(timer);
    }
  }
  return ask(main.model);
}

export const name = 'echan-summary';
export const inject = ['llm', 'agentDefaultModel'];

/**
 * @param {{llm:Llm,agentDefaultModel:{currentSelection:()=>Main},
 * get:(name:'appExit')=>(code:number)=>void} & {get:(name:'appReady')=>{onReady:(cb:()=>void)=>()=>void}}} ctx
 */
export function apply(ctx) {
  const exit = ctx.get('appExit');
  async function run() {
    let data = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) data += chunk;
    const request = JSON.parse(data);
    const main = request.main ?? ctx.agentDefaultModel.currentSelection();
    const output = await complete(ctx.llm, { ...request, main });
    process.stdout.write(JSON.stringify({ output }) + '\n');
  }
  return ctx.get('appReady').onReady(() => {
    void run().then(
      () => exit(0),
      () => exit(1)
    );
  });
}

// Where a reply's audio goes. Voice only: ffplay (or the configured player) reading s16le PCM on
// stdin, started on the first sentence and fed silence between sentences (kyoten-voice's player).
import { spawn as nodeSpawn } from 'node:child_process';
import { lazyPlayer, playerArgs } from '../voice/say.js';

/**
 * @typedef {{
 *   play: (pcm: Buffer, rate: number) => void,
 *   finish: () => Promise<void>,
 *   stop: () => void,
 * }} Sink
 */

/**
 * @param {{ player?: string[] | null, leadMs: number }} config
 * @param {{ spawn?: typeof nodeSpawn, log: (line: string) => void }} deps
 * @returns {Sink}
 */
export function playerSink(config, { spawn = nodeSpawn, log }) {
  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null;
  /** @type {Promise<void>} */
  let closed = Promise.resolve();
  let stopped = false;
  const playback = lazyPlayer((rate) => {
    const [cmd, args] = playerArgs(config.player ?? null, rate);
    const proc = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    child = proc;
    proc.on('error', (error) => log(`player: ${error.message}`));
    proc.stdin?.on('error', (error) => log(`player input: ${error.message}`));
    closed = new Promise((resolve) => {
      proc.once('close', () => {
        playback.stop();
        resolve();
      });
    });
    return { write: (pcm) => proc.stdin?.write(pcm) };
  }, config.leadMs);

  return {
    play: (pcm, rate) => {
      if (!stopped) playback.play(pcm, rate);
    },
    finish: async () => {
      if (stopped) return;
      playback.finish();
      child?.stdin?.end();
      await closed;
    },
    stop: () => {
      stopped = true;
      playback.stop();
      child?.kill();
    },
  };
}

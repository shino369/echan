// One reply at a time: a new job cancels the one playing (replaces kyoten-voice's generation
// file, PID files, and kill).

/**
 * @template J
 * @typedef {{ isAlive: () => boolean, onCancel: (fn: () => void) => void }} RunContext
 */

/**
 * @template J
 * @param {{
 *   run: (job: J, ctx: RunContext<J>) => unknown,
 *   log: (line: string) => void,
 *   onIdle?: () => void,
 * }} options
 */
export function createRunner({ run, log, onIdle = () => {} }) {
  /** @type {{ alive: boolean, cancels: (() => void)[], done: Promise<unknown> } | null} */
  let current = null;

  /** @param {NonNullable<typeof current>} task */
  function end(task) {
    task.alive = false;
    for (const fn of task.cancels.splice(0)) {
      try {
        fn();
      } catch (error) {
        log(`cancel: ${/** @type {Error} */ (error).message}`);
      }
    }
  }

  function cancel() {
    if (!current) return;
    const task = current;
    current = null;
    end(task);
  }

  /** @param {J} job @returns {Promise<unknown>} settles with run's result when the job ends or is cancelled */
  function start(job) {
    cancel();
    /** @type {NonNullable<typeof current>} */
    const task = { alive: true, cancels: [], done: Promise.resolve() };
    current = task;
    task.done = Promise.resolve()
      .then(() =>
        run(job, {
          isAlive: () => task.alive,
          onCancel: (fn) => {
            if (task.alive) task.cancels.push(fn);
            else fn();
          },
        })
      )
      .catch((error) => log(`job: ${error instanceof Error ? error.message : error}`))
      .finally(() => {
        task.alive = false;
        if (current === task) {
          current = null;
          onIdle();
        }
      });
    return task.done;
  }

  return {
    start,
    cancel,
    async whenIdle() {
      // A cancelled synthesis may take time to unwind. A stop can release
      // waiters immediately, before any replacement job has to finish.
      while (current) {
        const active = current;
        await new Promise((resolve) => {
          active.cancels.push(() => resolve(undefined));
          void active.done.then(resolve, resolve);
        });
      }
    },
    get busy() {
      return current !== null;
    },
  };
}

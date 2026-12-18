// The menu and headless writers share these defaults and argument constraints.
export const HARNESS_NAMES = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  dscc: 'DSCC',
  dsh: 'DSH',
};
export const SUMMARY_MODELS = {
  claude: 'haiku',
  codex: 'gpt-6-luna',
  agy: 'gemini-4-hydrogen-low',
  dscc: 'deepseek-flash',
};

/** @param {string} harness @param {unknown} model */
export function validSummaryModel(harness, model) {
  if (typeof model !== 'string') return false;
  // DSH looks up provider IDs directly. Other CLIs take an argv value.
  if (harness === 'dsh') return Boolean(model.trim()) && !/[\r\n\0]/.test(model);
  const id =
    harness === 'claude' || harness === 'dscc' ? /^\w[\w.:/@-]*(?:\[1m\])?$/ : /^\w[\w.:/@-]*$/;
  return id.test(model);
}

/** @param {unknown} name @returns {name is string} */
export function validDshProfile(name) {
  return (
    typeof name === 'string' &&
    name !== 'node_modules' &&
    /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_. -]*$/u.test(name) &&
    !/[. ]$/.test(name)
  );
}

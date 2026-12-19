// The approval event: Claude Code's PermissionRequest (and any future harness asking the user to
// allow a tool call). E-chan says one short fixed line for it, chosen by the tool's kind and never
// from the tool input, so the announcement is immediate and cannot read out a command or secret.

/** Tool names that run a command. */
const SHELL_TOOLS = new Set(['Bash', 'bash', 'pwsh', 'run_command']);
/** Tool names that edit files. */
const EDIT_TOOLS = new Set([
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'edit',
  'write',
  'apply_patch',
  'str_replace_editor',
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'sed_file',
  'notebook_edit',
]);
const READ_TOOLS = new Set(['Read', 'read', 'read_file', 'view_file']);
const WEB_TOOLS = new Set(['WebFetch', 'WebSearch', 'web_fetch', 'web_search']);

/**
 * The line E-chan says while an agent waits for a tool call to be approved.
 * @param {unknown} raw the hook payload (Claude Code: `tool_name` at the top level)
 * @returns {string}
 */
export function approvalLine(raw) {
  const name =
    raw && typeof raw === 'object' && 'tool_name' in raw && typeof raw.tool_name === 'string'
      ? raw.tool_name
      : '';
  if (!name) return 'おじさん、許可待ちだよ';
  if (SHELL_TOOLS.has(name)) return 'おじさん、コマンドの許可待ちだよ';
  if (EDIT_TOOLS.has(name)) return 'おじさん、ファイル編集の許可待ちだよ';
  if (READ_TOOLS.has(name)) return 'おじさん、ファイル読み込みの許可待ちだよ';
  if (WEB_TOOLS.has(name)) return 'おじさん、ネット検索の許可待ちだよ';
  return 'おじさん、ツールの許可待ちだよ';
}

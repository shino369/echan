// Use only the tool kind and harness. Never read out the command or other tool input.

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
 * Codex fires PermissionRequest before deciding whether a person needs to answer.
 * @param {unknown} raw the hook payload (Claude Code: `tool_name` at the top level)
 * @param {string} [harness]
 * @returns {string}
 */
export function approvalLine(raw, harness) {
  const name =
    raw && typeof raw === 'object' && 'tool_name' in raw && typeof raw.tool_name === 'string'
      ? raw.tool_name
      : '';
  const status = harness === 'codex' ? '許可を確認中だよ' : '許可待ちだよ';
  if (!name) return `おじさん、${status}`;
  if (SHELL_TOOLS.has(name)) return `おじさん、コマンドの${status}`;
  if (EDIT_TOOLS.has(name)) return `おじさん、ファイル編集の${status}`;
  if (READ_TOOLS.has(name)) return `おじさん、ファイル読み込みの${status}`;
  if (WEB_TOOLS.has(name)) return `おじさん、ネット検索の${status}`;
  return `おじさん、ツールの${status}`;
}

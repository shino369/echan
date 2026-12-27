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
 * @param {import('../voice/config.js').VoiceLanguage} [language]
 * @returns {string}
 */
export function approvalLine(raw, harness, language = 'ja') {
  const name =
    raw && typeof raw === 'object' && 'tool_name' in raw && typeof raw.tool_name === 'string'
      ? raw.tool_name
      : '';
  if (language !== 'ja') {
    const checking = harness === 'codex';
    const action = SHELL_TOOLS.has(name)
      ? ['run a command', '執行指令']
      : EDIT_TOOLS.has(name)
        ? ['edit a file', '編輯檔案']
        : READ_TOOLS.has(name)
          ? ['read a file', '讀取檔案']
          : WEB_TOOLS.has(name)
            ? ['search the web', '搜尋網路']
            : ['use a tool', '使用工具'];
    if (language === 'zh')
      return checking ? '正在確認是否可以' + action[1] + '。' : '正在等你允許我' + action[1] + '。';
    return (checking ? 'Checking permission to ' : 'Waiting for permission to ') + action[0] + '.';
  }
  const status = harness === 'codex' ? '許可を確認中だよ' : '許可待ちだよ';
  if (!name) return `おじさん、${status}`;
  if (SHELL_TOOLS.has(name)) return `おじさん、コマンドの${status}`;
  if (EDIT_TOOLS.has(name)) return `おじさん、ファイル編集の${status}`;
  if (READ_TOOLS.has(name)) return `おじさん、ファイル読み込みの${status}`;
  if (WEB_TOOLS.has(name)) return `おじさん、ネット検索の${status}`;
  return `おじさん、ツールの${status}`;
}

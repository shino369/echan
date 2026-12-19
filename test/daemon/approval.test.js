import { describe, expect, it } from 'vitest';
import { approvalLine } from '../../src/daemon/approval.js';

describe('approvalLine', () => {
  it('names the kind of tool the prompt is for', () => {
    for (const name of ['Bash', 'bash', 'pwsh', 'run_command']) {
      expect(approvalLine({ tool_name: name })).toBe('おじさん、コマンドの許可待ちだよ');
    }
    for (const name of [
      'Edit',
      'Write',
      'MultiEdit',
      'NotebookEdit',
      'apply_patch',
      'str_replace_editor',
      'edit_file',
    ]) {
      expect(approvalLine({ tool_name: name })).toBe('おじさん、ファイル編集の許可待ちだよ');
    }
    for (const name of ['Read', 'read', 'read_file', 'view_file']) {
      expect(approvalLine({ tool_name: name })).toBe('おじさん、ファイル読み込みの許可待ちだよ');
    }
    for (const name of ['WebFetch', 'WebSearch', 'web_fetch', 'web_search']) {
      expect(approvalLine({ tool_name: name })).toBe('おじさん、ネット検索の許可待ちだよ');
    }
  });

  it('calls any other named tool a tool, and an unnamed prompt just an approval', () => {
    expect(approvalLine({ tool_name: 'mcp__memory__search' })).toBe(
      'おじさん、ツールの許可待ちだよ'
    );
    expect(approvalLine({ tool_name: 'Custom' })).toBe('おじさん、ツールの許可待ちだよ');
    expect(approvalLine({})).toBe('おじさん、許可待ちだよ');
    expect(approvalLine({ tool_name: 1 })).toBe('おじさん、許可待ちだよ');
    expect(approvalLine(null)).toBe('おじさん、許可待ちだよ');
  });

  it('never repeats the tool input', () => {
    const line = approvalLine({
      tool_name: 'Bash',
      tool_input: { command: 'git push --force' },
    });
    expect(line).toBe('おじさん、コマンドの許可待ちだよ');
    expect(line).not.toContain('git');
  });
});

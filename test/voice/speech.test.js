import { describe, expect, test } from 'vitest';
import { redactSecrets } from '../../src/agents/redact.js';
import { japaneseShare, scriptRequests, splitRequests, toSpeech } from '../../src/voice/speech.js';

const config = { maxChars: 600, chunkChars: 80 };

describe('toSpeech', () => {
  test('keeps automatic pronunciation and chunk limits for ordinary bracketed text', () => {
    expect(toSpeech('テストは [pnpm] だよ。', config)).toEqual(['テストは [PNPM] だよ。']);
    const line = '[' + 'あ'.repeat(60) + ']以上です。';
    expect(toSpeech(line, { ...config, chunkChars: 50 })).toEqual([
      line.slice(0, 50),
      line.slice(50),
    ]);
  });

  test('drops fenced code blocks, tables, HTML, and images', () => {
    const text = [
      '設計書を直したよ。',
      '```js',
      'const a = 1;',
      '```',
      '| a | b |',
      '| - | - |',
      '| 1 | 2 |',
      '<div>あいう</div>',
      '![図](https://example.com/a.png)',
      'これで終わり。',
    ].join('\n');
    expect(toSpeech(text, config)).toEqual(['設計書を直したよ。', 'これで終わり。']);
  });

  test('drops a table without outer pipes, kept apart from prose that has a pipe', () => {
    const text = [
      '結果はこれ。',
      '',
      'ファイル | 長さ',
      ':--- | ---:',
      'T-s12-O1 | 14.6 秒',
      '',
      'A | B の順だよ。',
    ].join('\n');
    expect(toSpeech(text, config)).toEqual(['結果はこれ。', 'A | B の順だよ。']);
  });

  test('drops ASCII and box-drawing tables and trees', () => {
    const text = [
      '構成はこう。',
      '+------+------+',
      '| 名前 | 長さ |',
      '+------+------+',
      '┌──────┬──────┐',
      '│ 名前 │ 長さ │',
      '├──────┼──────┤',
      '┃ 声   ┃ 14秒 ┃',
      '║ 声   ║ 14秒 ║',
      '└──────┴──────┘',
      'voices/',
      '├── 声ファイル',
      'いい感じでしょ？',
    ].join('\n');
    expect(toSpeech(text, config)).toEqual(['構成はこう。', 'いい感じでしょ？']);
  });

  test('keeps a sentence with a box-drawing dash and one after a horizontal rule', () => {
    expect(toSpeech('それは──ないしょ。\n\n---\n\nまたね。', config)).toEqual([
      'それは──ないしょ。',
      'またね。',
    ]);
  });

  test('keeps backtick pairs when inline code looks like a TOKEN= secret', () => {
    const text = '表は（`-ot per_layer_token_embd=CPU`）で読めるよ。精度は `UD-IQ3_XXS` が一番。';
    expect(toSpeech(text, config)).toEqual(['表はで読めるよ。', '精度は UD-IQ3 XXS が一番。']);
  });

  test('ends a sentence at a heart that runs straight into the next words', () => {
    expect(toSpeech('作業はほぼ終わったよ♡手で叩いたら動いたの。', config)).toEqual([
      '作業はほぼ終わったよ。',
      '手で叩いたら動いたの。',
    ]);
  });

  test('keeps a sentence whole when a heart is named after punctuation', () => {
    expect(toSpeech('直したのは、♡のあとの句点だよ。', config)).toEqual([
      '直したのは、のあとの句点だよ。',
    ]);
  });

  test('drops a heart before punctuation without adding a stop', () => {
    expect(toSpeech('えらいね♡。すごいよ♡！', config)).toEqual(['えらいね。', 'すごいよ！']);
  });

  test('joins a number to its counter and keeps spaces around Latin words', () => {
    expect(toSpeech('作った 5 つの音声を 6 行ずつ Claude Code で 20 秒試したよ。', config)).toEqual(
      ['作った 5つの音声を 6行ずつ Claude Code で 20秒試したよ。']
    );
  });

  test('keeps link text and drops URLs', () => {
    expect(
      toSpeech(
        '詳しくは[公式の説明](https://docs.example.com/a)を読んでね。https://x.example.com も見てね。',
        config
      )
    ).toEqual(['詳しくは公式の説明を読んでね。', 'も見てね。']);
  });

  test('says what pnpm check does and removes POSIX and Windows file paths', () => {
    expect(
      toSpeech(
        '`pnpm check` が通ったよ。docs/DESIGN.md:12 と C:\\Users\\me\\proj\\src\\a.js を直したの。',
        config
      )
    ).toEqual(['チェック が通ったよ。', 'と を直したの。']);
  });

  test('keeps the subject when reporting the task verification result', () => {
    expect(toSpeech('`pnpm task verify` は通過。次は Windows での実機テストね。', config)).toEqual([
      'タスクの検証 は通過。',
      '次は Windows での実機テストね。',
    ]);
  });

  test('does not turn an English check result into Japanese speech', () => {
    expect(toSpeech('`pnpm task verify` passed. `pnpm check` also passed.', config)).toEqual([]);
  });

  test('keeps a short identifier in inline code and replaces a dropped command before a particle', () => {
    expect(
      toSpeech(
        '既定は `"jev"` にしたよ。`pnpm exec vitest run --config a.js` で確かめたの。',
        config
      )
    ).toEqual(['既定は jev にしたよ。', 'コマンドで確かめたの。']);
    expect(toSpeech('`pnpm check` の結果だよ。', config)).toEqual(['チェック の結果だよ。']);
  });

  test('keeps function and method names from inline code calls without their arguments', () => {
    expect(
      toSpeech(
        '`toSpeech(text, UNCAPPED)` の時点で、選んだ文を `splitRequests()` で分割したあとに `.filter(hasJapanese)` をかけると落ちるよ。',
        { maxChars: 600, chunkChars: 120 }
      )
    ).toEqual([
      'toSpeech の時点で、選んだ文を splitRequests で分割したあとに filter をかけると落ちるよ。',
    ]);
    expect(toSpeech("`win.setAlwaysOnTop(true, 'floating')` を呼ぶよ。", config)).toEqual([
      'setAlwaysOnTop を呼ぶよ。',
    ]);
    expect(toSpeech("`readFile('src/voice/speech.js')` を呼ぶよ。", config)).toEqual([
      'readFile を呼ぶよ。',
    ]);
    expect(toSpeech("`readFile('src/voice/speech.js')` だよ。", config)).toEqual([
      'readFile だよ。',
    ]);
    expect(toSpeech('`re.test(/a/g)` を呼ぶよ。', config)).toEqual(['test を呼ぶよ。']);
    expect(toSpeech('`text.includes("(")` で判定するよ。', config)).toEqual([
      'includes で判定するよ。',
    ]);
    expect(toSpeech('`text.replace(/"/g, "")` で消すよ。', config)).toEqual(['replace で消すよ。']);
    expect(toSpeech('`foo() + bar()` の結果だよ。', config)).toEqual(['その処理の結果だよ。']);
    expect(toSpeech('この条件 `area.width > 0 && area.height > 0` で判定するよ。', config)).toEqual(
      ['この条件 で判定するよ。']
    );
    expect(toSpeech('このコマンド `git status` で確認するよ。', config)).toEqual([
      'このコマンド で確認するよ。',
    ]);
  });

  test('does not silence a short Japanese reply because of kept inline-code identifiers', () => {
    const reply = ['修正済み。', '- `setAlwaysOnTop()`', '- `setWindowPos()`'].join('\n');
    expect(toSpeech(reply, config)).toEqual(['修正済み。']);
  });

  test('keeps simple boolean or numeric key-value inline code and falls back for complex expressions', () => {
    expect(toSpeech('`jev: true` の時は `scale: 3.9` にしたよ。', config)).toEqual([
      'jev true の時は scale 3.9 にしたよ。',
    ]);
    expect(toSpeech('`chunkChars: 80` と `maxChars: 600` だよ。', config)).toEqual([
      'chunkChars 80 と maxChars 600 だよ。',
    ]);
    expect(toSpeech('`area.width > 0 && area.height > 0` のときだよ。', config)).toEqual([
      'その処理のときだよ。',
    ]);
    const out = toSpeech('`token: sk-abcdefghijklmnopqrstuvwxyz123456` の時だよ。', config);
    expect(out.join('')).not.toMatch(/sk-/);
    expect(out).toEqual(['の時だよ。']);
    // Numeric secret key-value pairs (including keys unknown to redactSecrets) must never be spoken.
    const numSecret = toSpeech(
      '原因は `token: 482910` でした。設定は `password: 123456` です。`password: 123456` では動かないよ。',
      config
    );
    expect(numSecret.join('')).not.toMatch(/123456|482910|password|token/);
    expect(numSecret).toEqual(['原因は でした。', '設定は です。', 'では動かないよ。']);
    const otpSecret = toSpeech(
      '`otp: 123456` でログインしたよ。`x-api-key: 123456` を設定したよ。',
      config
    );
    expect(otpSecret.join('')).not.toMatch(/123456|otp|x-api-key/);
  });

  test('drops backticked file:line references and labels backticked file paths and URLs before particles', () => {
    expect(toSpeech('原因は `speech.js:42` だよ。', config)).toEqual(['原因は だよ。']);
    expect(toSpeech('`DESIGN.md:12` を直したよ。', config)).toEqual(['そのファイルを直したよ。']);
    expect(toSpeech('`speech.test.js:42` を直したよ。', config)).toEqual([
      'そのファイルを直したよ。',
    ]);
    expect(toSpeech('`speech.js:42:10` を直したよ。', config)).toEqual([
      'そのファイルを直したよ。',
    ]);
    expect(toSpeech('`src/voice/speech.js` を直したよ。', config)).toEqual([
      'そのファイルを直したよ。',
    ]);
    expect(toSpeech('`src/日本語.js` を直したよ。', config)).toEqual(['そのファイルを直したよ。']);
    expect(toSpeech('`C:\\Program Files\\app.exe` を起動したよ。', config)).toEqual([
      'そのファイルを起動したよ。',
    ]);
    expect(toSpeech('ファイル `src/voice/speech.js` を直したよ。', config)).toEqual([
      'ファイル を直したよ。',
    ]);
    expect(toSpeech('`https://github.com/shino369/echan/pull/48` を開いたよ。', config)).toEqual([
      'リンクを開いたよ。',
    ]);
    expect(toSpeech('空文字 `""` を渡すと落ちるよ。', config)).toEqual([
      '空文字 を渡すと落ちるよ。',
    ]);
  });

  test('handles multi-character particles after dropped commands and expressions', () => {
    expect(toSpeech('`pnpm exec vitest run` からエラーが出たよ。', config)).toEqual([
      'コマンドからエラーが出たよ。',
    ]);
    expect(
      toSpeech('`area.width > 0 && area.height > 0` より簡単な条件にしたよ。', config)
    ).toEqual(['その処理より簡単な条件にしたよ。']);
  });

  test('drops commit hashes, commit ranges, and arrow-only brackets left empty', () => {
    expect(
      toSpeech(
        'プッシュ完了したよ♡（`9f8ad5d..c934499` → https://github.com/shino369/echan/pull/48）',
        config
      )
    ).toEqual(['プッシュ完了したよ']);
    expect(toSpeech('コミット `a98a01a` を確認したよ。', config)).toEqual([
      'コミット を確認したよ。',
    ]);
    expect(toSpeech('コミット `7038225` を確認したよ。', config)).toEqual([
      'コミット を確認したよ。',
    ]);
    expect(toSpeech('`9171193..7038225` で直したよ。', config)).toEqual(['コミットで直したよ。']);
    expect(toSpeech('`a98a01a` を確認したよ。`9f8ad5d..c934499` で直したよ。', config)).toEqual([
      'コミットを確認したよ。',
      'コミットで直したよ。',
    ]);
    expect(toSpeech('さっきの `a98a01a` が原因だよ。', config)).toEqual([
      'さっきの コミットが原因だよ。',
    ]);
  });

  test('keeps fractions and numbers with slashes', () => {
    expect(toSpeech('6 行ずつで **20/24** だったよ。', config)).toEqual([
      '6行ずつで 20/24 だったよ。',
    ]);
  });

  test('should turn underscores inside a name into spaces, which Drama reads whole', () => {
    expect(toSpeech('Q4_K_M で 19.4 GB だよ。', config)).toEqual(['Q4 K M で 19.4 GB だよ。']);
  });

  test('should drop # before a number so it is not read as a hashtag', () => {
    expect(toSpeech('PR #81 をマージしたよ。', config)).toEqual(['PR 81 をマージしたよ。']);
  });

  test('should upper-case a lowercase word with no vowel so it is spelled out', () => {
    expect(toSpeech('`pnpm` と llm と ffmpeg を使うよ。', config)).toEqual([
      'PNPM と LLM と ffmpeg を使うよ。',
    ]);
  });

  test('drops brackets and leading punctuation left empty', () => {
    expect(
      toSpeech(
        'キーを発行したら（https://console.example.com/keys）、教えてね。\n- `jev`：1 行ずつ聞くの。',
        config
      )
    ).toEqual(['キーを発行したら、教えてね。', 'jev：1行ずつ聞くの。']);
    expect(toSpeech('- `jev-batch --all-lines-at-once --flag`：まとめて聞くの。', config)).toEqual([
      'まとめて聞くの。',
    ]);
  });

  test('drops markdown symbols, hearts, and emoji', () => {
    expect(toSpeech('## 結果\n- **えらい**よ♡\n> 引用だよ🎉', config)).toEqual([
      '結果',
      'えらいよ',
      '引用だよ',
    ]);
  });

  test('treats a heart or emoji before a space as a sentence end', () => {
    expect(toSpeech('おまたせ、おじさん♡ 設計書を直したよ🎉 えらいでしょ', config)).toEqual([
      'おまたせ、おじさん',
      '設計書を直したよ',
      'えらいでしょ',
    ]);
  });

  test('removes secrets', () => {
    const out = toSpeech('キーは ghp_abcdefghijklmnopqrstuvwxyz0123456789AB だよ。', config).join(
      ''
    );
    expect(out).not.toMatch(/ghp_/);
    expect(out).toContain('キーは');
  });

  test('reuses clean text without changing its speech', () => {
    const text = 'できたよ。テストも通ったよ。';
    expect(redactSecrets(text)).toBe(text);
    expect(toSpeech(text, config, { clean: true })).toEqual(['できたよ。', 'テストも通ったよ。']);
    const crlf = '一行目だよ。\r\n二行目だよ。';
    expect(redactSecrets(crlf)).toBe(crlf);
    expect(toSpeech(crlf, config, { clean: true })).toEqual(toSpeech(crlf, config));
  });

  test('still redacts matches created by stripping markup when text is clean', () => {
    const raw = '`TOKEN`=abc だよ。';
    expect(redactSecrets(raw)).toBe(raw);

    expect(toSpeech(raw, config, { clean: true })).toEqual(toSpeech(raw, config));
    expect(toSpeech(raw, config, { clean: true })).toEqual(['TOKEN= だよ。']);
  });

  test('shapes a long keyword blob in linear time', () => {
    const blob = 'TOKEN'.repeat(20_000);

    const started = performance.now();
    const result = toSpeech(blob, config, { clean: true });
    const elapsed = performance.now() - started;

    expect(result).toEqual([]);
    expect(elapsed).toBeLessThan(200);
  });

  test('skips a reply that is mostly not Japanese', () => {
    expect(
      toSpeech('I fixed the design and updated section five of the document.', config)
    ).toEqual([]);
  });

  test('drops sentences with no Japanese inside a Japanese reply', () => {
    expect(toSpeech('テストを足したよ。All tests pass now. 次は実装ね。', config)).toEqual([
      'テストを足したよ。',
      '次は実装ね。',
    ]);
  });

  test('keeps English words inside a Japanese sentence', () => {
    expect(toSpeech('Jev の結果がよかったよ。', config)).toEqual(['Jev の結果がよかったよ。']);
  });

  test('caps the reply at maxChars on a sentence end', () => {
    const text = 'あいうえお。'.repeat(10);
    const out = toSpeech(text, { ...config, maxChars: 20 });
    expect(out.join('').length).toBeLessThanOrEqual(20);
    expect(out).toEqual(['あいうえお。', 'あいうえお。', 'あいうえお。']);
  });

  test('returns nothing for empty or non-string input', () => {
    expect(toSpeech('', config)).toEqual([]);
    expect(toSpeech(undefined, config)).toEqual([]);
  });
});

describe('splitRequests', () => {
  test('splits at 。！？ and line breaks', () => {
    expect(splitRequests('よしよし！がんばったね。次は？\nやろうね', 80)).toEqual([
      'よしよし！',
      'がんばったね。',
      '次は？',
      'やろうね',
    ]);
  });

  test('cuts a sentence over chunkChars at 、', () => {
    expect(splitRequests('あいうえおかきくけこ、さしすせそたちつてと、なにぬねの。', 12)).toEqual([
      'あいうえおかきくけこ、',
      'さしすせそたちつてと、',
      'なにぬねの。',
    ]);
  });

  test('keeps closing quotes with their sentence', () => {
    expect(splitRequests('「見よ？」の 1 行だけ。『だめ！』って言ったの。', 80)).toEqual([
      '「見よ？」の 1行だけ。',
      '『だめ！』って言ったの。',
    ]);
  });

  test('hard-cuts a long sentence without 、 at chunkChars', () => {
    expect(splitRequests('あ'.repeat(20) + '。', 10)).toEqual([
      'あ'.repeat(10),
      'あ'.repeat(10),
      '。',
    ]);
  });

  test('breaks long clauses at separators or word boundaries instead of splitting English words', () => {
    const s =
      'いま拡大確認シートと Echan v2.3.psd2live・Web・Cubism5・VTube Studio の本エクスポートを仕上げてるところだから、終わったらすぐ目視チェックするね';
    expect(splitRequests(s, 50)).toEqual([
      'いま拡大確認シートと Echan v2.3.psd2live・Web・Cubism5',
      'VTube Studio の本エクスポートを仕上げてるところだから、終わったらすぐ目視チェックするね',
    ]);
    // Space boundary when there is no punctuation separator.
    expect(splitRequests('これは長い文章で VTube Studio を使ってテストしているよ', 20)).toEqual([
      'これは長い文章で VTube',
      'Studio を使ってテストしているよ',
    ]);
    // Unspaced Japanese + English token boundary.
    expect(splitRequests('あいうえおかきくけこStudioです', 13)).toEqual([
      'あいうえおかきくけこ',
      'Studioです',
    ]);
    // Soft punctuation (closing bracket / colon) kept with the first chunk.
    expect(splitRequests('あいうえお（テスト）かきくけこさしすせそ', 12)).toEqual([
      'あいうえお（テスト）',
      'かきくけこさしすせそ',
    ]);
    // Leading space after 、 does not drop characters or break word protection.
    expect(splitRequests('確認した、 あいうえおかきくけこさしすせそ', 10)).toEqual([
      '確認した、',
      'あいうえおかきくけこ',
      'さしすせそ',
    ]);
    expect(splitRequests('テスト、 あいうえおVTubeStudioです', 11)).toEqual([
      'テスト、あいうえお',
      'VTubeStudio',
      'です',
    ]);
    // Does not glue parts back together without their dropped separator.
    expect(
      splitRequests(
        'いま拡大確認シートと全体の確認作業を進めていて最終の目視チェックのために VTube Studioよね',
        50
      )
    ).toEqual([
      'いま拡大確認シートと全体の確認作業を進めていて最終の目視チェックのために VTube',
      'Studioよね',
    ]);
    expect(splitRequests('テストだよ・Web・Cubism5', 16)).toEqual(['テストだよ・Web', 'Cubism5']);
    // Leading Latin word is not orphaned and dropped by toSpeech.
    expect(
      toSpeech(
        'Jev の結果がよかったからそのまま本エクスポートの仕上げまで一気に進めて確認まで終わらせておいたよね。',
        { maxChars: 600, chunkChars: 50 }
      )
    ).toEqual([
      'Jev の結果がよかったからそのまま本エクスポートの仕上げまで一気に進めて確認まで終わらせておいたよ',
      'ね。',
    ]);
    // Middle dot right at limit or repeated middle dots do not leave stray dots.
    expect(splitRequests('あいうえおかきくけこ・かきくけこ', 10)).toEqual([
      'あいうえおかきくけこ',
      'かきくけこ',
    ]);
    expect(splitRequests('あいうえお・・かきくけこ', 7)).toEqual(['あいうえお', 'かきくけこ']);
    // Non-positive chunkChars does not loop infinitely.
    expect(splitRequests('あいうえお', 0)).toEqual(['あいうえお']);
    expect(splitRequests('あいうえお', -5)).toEqual(['あいうえお']);
    // Never splits a UTF-16 surrogate pair across chunks.
    expect(splitRequests('あい𠮟うえお', 3)).toEqual(['あい', '𠮟う', 'えお']);
  });

  test('never cuts inside a [tag] or a <scoped> tag', () => {
    const text = 'あ'.repeat(42) + '[soft breathy giggle]' + 'い'.repeat(10);
    expect(splitRequests(text, 50)).toEqual([
      'あ'.repeat(42),
      '[soft breathy giggle]' + 'い'.repeat(10),
    ]);
    const scoped = 'あ'.repeat(44) + '<emphasis>とくべつ</emphasis>' + 'い'.repeat(6);
    expect(splitRequests(scoped, 50)).toEqual([
      'あ'.repeat(44),
      '<emphasis>とくべつ</emphasis>' + 'い'.repeat(6),
    ]);
  });

  test('keeps adjacent tags with their words even when the tags alone exceed the limit', () => {
    const line = '[calm, reflective narrative tone][soft breathy giggle]今日はこんなお話だよ。';
    expect(scriptRequests(line, 50, true, true)).toEqual([line]);
    const spaced = line.replace('][', '] [');
    expect(scriptRequests('ねえ。' + spaced, 50, true, true)).toEqual(['ねえ。', spaced]);
    expect(scriptRequests('ねえ' + line, 50, true, true)).toEqual(['ねえ', line]);
    expect(splitRequests('[pause]𠮟るよ。', 8)).toEqual(['[pause]𠮟', 'るよ。']);
  });

  test.each(['【こんにちは】', '“こんにちは”', '、こんにちは。'])(
    'keeps tags with the next words when only punctuation fits before %s',
    (text) => {
      const line = '[calm, reflective narration][soft breathy giggle]' + text;
      expect(scriptRequests('ねえ。' + line, 50, true, true)).toEqual(['ねえ。', line]);
    }
  );

  test('keeps the final question mark when only punctuation overflows a v5 request', () => {
    const line = '[sharp gasp][startled, breathy]びっくりした……!いつからそこにいたの?';
    expect(scriptRequests(line, 50, false, true)).toEqual([line]);
  });

  test('balances literal scopes at stops inside quotes without a mapped voice tag', () => {
    expect(scriptRequests('<soft>「本当？好き?本当に？」</soft>', 50, false, true)).toEqual([
      '<soft>「本当？</soft>',
      '<soft>好き?</soft>',
      '<soft>本当に？」</soft>',
    ]);
  });

  test('drops URLs and HTML within scopes without losing the words after them', () => {
    expect(scriptRequests('<soft>https://example.com</soft>おやすみ。', 50, true, true)).toEqual([
      'おやすみ。',
    ]);
    expect(scriptRequests('<soft>ねえ。<b>hidden</b>しっ。</soft>', 50, true, true)).toEqual([
      '<soft>ねえ。</soft>',
      '<soft>しっ。</soft>',
    ]);
  });

  test('never cuts right after a sentence-leading v5 tag, so the tag stays with its text', () => {
    const line =
      '[gentle, tender, breathy]おやすみなさいまた明日もきっといっしょにいようね本当に。';
    expect(scriptRequests(line, 50, false, true)).toEqual([
      '[gentle, tender, breathy]おやすみなさいまた明日もきっといっしょにいようね本',
      '当に。',
    ]);
  });
});

describe('japaneseShare', () => {
  test('counts kana and kanji among letters', () => {
    expect(japaneseShare('あいab')).toBe(0.5);
    expect(japaneseShare('123 !!')).toBe(0);
  });
});

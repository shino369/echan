---
name: asmr
description: Run a chat-based whispered ASMR script or reading through E-chan (echan) with full control mode — each line spoken with an explicit voice tag such as [囁き], its tagless text in the dialogue box and chat reply, and an avatar cue played with the audio, waiting for the voice to finish before the next line. Covers Irodori-TTS v5 (English free-form and scoped tags) and Drama-3-Japanese (Japanese inline tags). Use when the user asks for ASMR, 囁き, 甘々囁き声ASMR, a whisper reading, a voice-drama script, or a line-by-line timed spoken performance with E-chan.
---

# E-chan ASMR and scripted readings

Run every command as `pnpm plugin run echan <command>` in kyoten, or `node <clone>/cli/echan.js
<command>` elsewhere. Exit 0 is done; exit 1 prints `Error:` and a `Fix:` line (retry once with
it). Full control mode pauses the automatic hooks, so the tagger, summarizer, progress notes, and
hook cues cannot change or interrupt a line; `say` drives the voice, dialogue box, and cue for
each line.

For everyday replies, poses, or outfits, use the `echan` skill instead.

## Before line 1

```bash
pnpm plugin run echan voice status   # engine up? which model and voice file?
pnpm plugin run echan control on     # automatic replies, summaries, notes and hook cues go silent
```

- `say` needs `control` and `voice` on. With `avatar` on, each line also lip-syncs her, shows
  its text in the dialogue box, and plays a cue; turn `voice on` / `avatar on` only when the
  user wants them. A stopped daemon or engine is started by the first `say`, which can take a
  few seconds longer.
- `voice status` names the engine and model (`irodori-tts-v5…` or a Drama `…Q4_K.gguf`); the
  tag syntax below depends on it. Leave the voice as it is unless the user asks; `voice voice`
  lists the voices and `voice voice <name>` switches.

## Writing a line

A line is about 80 Japanese characters — a few short sentences in character. Start every line
with one of the configured voice tags; its cue plays, and the same tag is applied to every
sentence of the line:

```text
[囁き]しーっ……お耳元でお話ししてあげるね。ねえ、聞こえてる？
```

Voice tags: `[囁き]`, `[優しく]`, `[甘えるように]`, `[からかうように]`, `[呆れたように]`,
`[心配そうに]`, `[得意げに]`. An unknown leading tag is refused with the valid list; a line with
no tag is spoken plainly. Tags written inside the line depend on the engine:

### Irodori-TTS v5 (`irodori-tts-v5…`)

The leading voice tag maps to v5's tags (`[囁き]` → `<whisper>` around each sentence). The line
may also use v5's own tags, in lower-case English:

- **Free-form tags** for delivery and non-verbal sounds, where the effect or sound belongs:
  `[gentle, intimate]`, `[tender, breathy]`, `[breathy, coaxing]`, `[soft inhalation]`,
  `[soft inhale]`, `[soft breathy exhale]`, `[breathy sigh]`, `[soft breathy giggle]`,
  `[pause]`, `[long pause]`, `[brief pause]`. One to three comma-separated words are typical;
  breaths, sighs, and pauses are the most reliable. Put them at a sentence start or after `、`,
  `…`, or `。`, not inside a word. Tags are not read aloud, and text without tags sounds flat,
  so give whispered lines a delivery tag and breaths where they belong.
- **Scoped tags** for exact spans: `<soft>`…`</soft>`, `<whisper>`…`</whisper>`,
  `<slow>`…`</slow>`, `<fast>`…`</fast>`, `<forceful>`…`</forceful>`,
  `<emphasis>`…`</emphasis>`, `<stress>`…`</stress>`. Close every tag you open; echan
  re-balances them per sentence, so a scope may wrap the whole line.
- A leading free-form English tag is accepted in place of a voice tag; it has no cue, so add
  `--cue <name>` when you want one.

```bash
pnpm plugin run echan say --wait "[囁き][gentle, intimate]こんばんは。[soft inhale]今日も一日、よく頑張りましたね。"
pnpm plugin run echan say --wait "[囁き]<soft>[tender, breathy]おやすみなさい。[long pause]また明日ね。</soft>"
```

### Drama-3-Japanese (`…Drama…gguf`, engine drama)

Use the leading voice tag as above, and Drama's Japanese inline tags from its tag list where
the effect starts — an unknown tag can be read aloud, so stick to known ones:

- Closeness and breath: `[耳元で]`, `[吐息]`, `[息多めに]`, `[息遣い]`, `[息を吸う音]`,
  `[息を吐く音]`, `[か細い声で]`, `[リップノイズ]`
- Delivery and feeling: `[甘えた声で]`, `[照れながら]`, `[恥ずかしそうに]`, `[嬉しそうに]`,
  `[優しく]`, `[くすくす笑い]`, `[含み笑い]`, `[眠そうに]`, `[あくび]`
- Pace and pauses: `[ゆっくりと]`, `[少し間を置いて]`, `[一呼吸おいて]`, `[ため息]`

```bash
pnpm plugin run echan say --wait "[囁き]こんばんは。[吐息]今日も一日、よく頑張りましたね。"
pnpm plugin run echan say --wait "[囁き]おやすみなさい。[少し間を置いて]また明日ね。[照れながら]えへへ。"
```

Keep tags inside a sentence on Drama; a tag alone after the final `。` becomes its own
sound-only take.

### All engines

- English free-form tags and `<scoped>` tags are Irodori-TTS v5 only; on Drama-3-Japanese only
  its Japanese tags apply. On Irodori-TTS v4.1 the configured voice tags map to their emoji
  (inline ones included), and other tags are dropped.
- The cue comes from the leading configured voice tag (`motions.json`); inline tags never change
  it, so use `--cue <name>` for the avatar.
- The line is spoken exactly as written — no tagger, no summary, no reply-length cap — after
  the usual shaping (code, URLs, paths, and emoji are dropped; `♡` between kana and the next
  letter becomes `。`), so write it as it should be heard.

## The loop

For each line, in one turn (nothing else in between unless the user speaks):

1. Reply in chat with the plain line — the tagless text the user reads.
2. Call `say --wait` with the tagged line:

```bash
pnpm plugin run echan say --wait "[囁き]しーっ……お耳元でお話ししてあげるね。"
pnpm plugin run echan say --wait "[囁き]ねえ、聞こえてる？" --cue pat
```

`--wait` prints `say done` only after the line finishes playing (synthesis plus every sentence),
so it is the timer: start the next line only after it returns, with no extra sleep. As each
sentence's audio starts, its tagless text appears in the dialogue box and the tag's cue from
`motions.json` plays (`[囁き]` → `whisper`, `[甘えるように]` → `smile`, `[優しく]` → `gentle`,
`[からかうように]` → `teasing`, `[呆れたように]` → `sigh`, `[心配そうに]` → `worried`,
`[得意げに]` → `proud`). `--cue <name>` overrides that cue for the line and `--cue none` plays
none; `pnpm plugin run echan cues` lists every cue name (`pat`, `shy`, `sleepy`, `wink`, …). The
dialogue box shows only the spoken words: free-form, scoped, and inline tags are removed from
it. Do not call `cue` or `text` between lines — `say` already shows the bubble and plays the cue.

- One `say` at a time: a new `say` interrupts the line playing.
- On `Error:` (exit 1), apply its `Fix:` and retry once: `control mode is off` → `control on`;
  `voice is off` → `voice on`; `unknown voice tag …` → use one of the listed tags or a v5
  free-form English tag; `the line was not spoken` → check `voice status` (engine up) and retry;
  `the echan daemon did not start` → `daemon status`.
- To stop mid-script when the user asks: `pnpm plugin run echan voice stop` (playback stops and
  a waiting `say --wait` exits 1), then turn control off.

## After the script

```bash
pnpm plugin run echan control off    # automatic replies, summaries, notes and cues return
```

Always turn control off when the script ends or is abandoned. `pnpm plugin run echan off` also
clears it, but turns off the avatar and voice too — use it only when the user wants everything
off.

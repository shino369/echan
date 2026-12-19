---
name: asmr
description: Run a chat-based whispered ASMR script or reading through E-chan (echan) with full control mode — each line spoken with an explicit voice tag such as [囁き], its tagless text in the dialogue box and chat reply, and an avatar cue played with the audio, waiting for the voice to finish before the next line. Use when the user asks for ASMR, 囁き, 甘々囁き声ASMR, a whisper reading, a voice-drama script, or a line-by-line timed spoken performance with E-chan.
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
- `voice status` shows the active model and voice file (e.g.
  `voice file: echan (…/echan-irodori.voice.gguf)`). Leave them as they are unless the user
  asks; `voice voice` lists the voices and `voice voice <name>` switches.

## Writing a line

A line is about 80 Japanese characters — a few short sentences in character. Put the voice tag
once at the start; the same tag is applied to every sentence of the line:

```text
[囁き]しーっ……お耳元でお話ししてあげるね。ねえ、聞こえてる？
```

- Voice tags: `[囁き]` (the whisper; on Irodori-TTS v5 each sentence goes out as `<whisper>`),
  `[優しく]`, `[甘えるように]`, `[からかうように]`, `[呆れたように]`, `[心配そうに]`,
  `[得意げに]` — the configured voice tags; an unknown tag is refused with the valid list. A
  line with no tag is spoken plainly.
- Keep the tag only at the start. Later `[tags]` are not removed from the dialogue-box text
  (they change the voice but show in the bubble as written); use `--cue` for a different
  expression, or split the line into two `say` calls for two voice tags.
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
none; `pnpm plugin run echan cues` lists every cue name (`pat`, `shy`, `sleepy`, `wink`, …). Do
not call `cue` or `text` between lines — `say` already shows the bubble and plays the cue.

- One `say` at a time: a new `say` interrupts the line playing.
- On `Error:` (exit 1), apply its `Fix:` and retry once: `control mode is off` → `control on`;
  `voice is off` → `voice on`; `unknown voice tag …` → use one of the listed tags;
  `the line was not spoken` → check `voice status` (engine up) and retry;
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

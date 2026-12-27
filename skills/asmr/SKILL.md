---
name: asmr
description: Use for requested E-chan ASMR, 囁き, 朗読, voice drama, or a script to speak aloud one line at a time. Run full control mode with timed speech, plain chat lines and synced avatar cues. For writing a script without playback, stay in chat.
---

# Speak a script with E-chan

Run every command as `pnpm plugin run echan <command>` in kyoten, or `node <clone>/cli/echan.js
<command>` elsewhere. Use the same command prefix throughout. Run one command at a time.

## Follow these steps in order

1. **Check first.** Run `pnpm plugin run echan voice status`. Read the model and engine from
   the first line. A down engine starts on the first `say`. The voice switch is separate.
   If the prompt says voice is off, run `pnpm plugin run echan voice on` only for requested
   playback. Keep the chosen model, speaker and avatar settings. If setup fails, stop here
   and restore any switches you changed.
2. **Start once.** Run `pnpm plugin run echan control on`. This pauses automatic speech and
   hook cues. If full control is already on, continue the session.
3. **Repeat for each line.** Send the spoken words alone in chat, without tags or commentary.
   Immediately run one `say --wait` command with the same words and the tags.
   Wait for **`say done`** before sending the next chat line. A second `say` interrupts the
   first. Never batch lines, sleep, or run separate `cue` or `text` commands.
4. **Finish.** After the last `say done`, run `pnpm plugin run echan control off` to restore
   automatic replies. Do this on errors and cancellation too. If you enabled voice just for
   this reading, restore it with `pnpm plugin run echan voice off`. Leave the avatar running.

**Stop request during playback** — Run `pnpm plugin run echan voice stop`, then step 4.
Never replay a cancelled line.

**If a command fails** — Pause the loop. For an unknown tag or cue, correct it from the printed
list and retry that command once. For `voice is off` during requested playback, enable voice as in
step 1 and retry once. If playback fails or times out, part of the line may have played.
Run `pnpm plugin run echan voice stop` and skip the retry. If the error persists, restore
the switches you changed in steps 1 and 2 and report what failed.

## Example of one line in step 3

Chat line

> しーっ……お耳元でお話ししてあげるね。

Tool command

```bash
pnpm plugin run echan say --wait "[囁き]しーっ……お耳元でお話ししてあげるね。"
```

Use the user's words. Quote the line safely for your shell. Keep each line short, usually one
or two sentences. With the avatar on, `say` handles the bubble, lip sync and cue.

## Choose tags for the current engine

Check `pnpm plugin run echan voice language` before scripting.
Use the selected language. E-chan defaults to Japanese. For English (`en`),
use plain English for KittenTTS 2 or one leading `[whisper]` for Drama 3.
For Mandarin (`zh`), use Traditional or Simplified Chinese with VoxCPM2.
A leading `[whisper]` requests a softer delivery. For either language,
skip the Japanese markup below and keep the spoken text in chat without
the tag. See docs/voice.md for setup and language selection.

**Defaults for every engine** — Start with `[囁き]` for whispering or `[優しく]` for gentle
speech. For plain reading, omit the tag. If unsure of the engine, use only these defaults.
Other built-in voice tags are `[甘えるように]`, `[からかうように]`, `[呆れたように]`, `[心配そうに]`
and `[得意げに]`. A configured voice tag at the start repeats each sentence and selects the cue.
Native tags stay where written and never select a cue. Add `--cue pat` to override the cue
or `--cue none` to suppress it. Use `pnpm plugin run echan cues` for available names.

### Irodori-TTS v5 including PDD

- **E-chan voice tag** — Keep the optional Japanese tag first. By default, E-chan converts
  `[囁き]` to `<whisper>…</whisper>` around each sentence. Write the whisper instruction only once.
- **Irodori tags** — Use short lowercase English descriptions (up to 60 characters each) like
  `[gentle, breathy]` for delivery. Place a breath or giggle where it happens, even at the start
  or end. Try `[soft inhalation]`, `[soft exhale]`, `[soft breathy giggle]`, `[breathy sigh]`,
  `[pause]` or `[long pause]`. You can put an event and delivery together, as in
  `[soft inhale][shy, breathy]`.
- Wrap exact words in paired tags. Use `<soft>` or `<whisper>` for a line, `<slow>`,
  `<fast>` or `<forceful>` for a phrase, and `<emphasis>` or the rarer `<stress>` for a word.
  Close nested tags in reverse order. Repeat a delivery tag where needed after a sentence break.
- **Hypnotic / sleep-induction voice** — For a warm, slow trance tone, omit `[囁き]` (do not mix
  `[囁き]` and `<soft>` on the same line, as `[囁き]` forces pure unvoiced `<whisper>`). Wrap the
  line in `<soft>` with `[soothing half-whisper, hypnotic, dreamy]` or
  `[hypnotic tone, soothing half-whisper, languid]`, nest `<slow>` around countdowns or sparse
  breathing cues with `[pause]` / `[long pause]` (or `[rhythmic breathing]` for guided breathing),
  and use `[trailing into a whisper]` near the end. When dropping from a `<soft>` countdown into an
  intense unvoiced ear-whisper (e.g., lines right after `ゼロ`), start a **new `say --wait` line**
  with `[囁き]` alone rather than mixing `<soft>` and `<whisper>` in one line, which often drifts
  back toward voiced speech. Because omitting `[囁き]` selects no automatic cue, pass
  `--cue whisper` (focused) or `--cue sleepy` (wind-down); `--cue` sets the avatar pose without
  changing voice tags. Note that `say` accepts only `--wait` and `--cue` (no `--duration-scale`,
  `--seed`, or CFG flags), so pace live lines with `<slow>`, pauses, and `……`.
- **Lip, kiss, and wet ASMR sounds** — A bare `[wet kissing sound]` often drops under a reference
  voice, and putting wet ear-licking inside pure `<whisper>` (`[囁き]`) strips oral resonance into
  dry rustling. For realistic wet sounds, prefer **`<soft>[intimate, breathy]`** (with
  `--cue whisper` or `--cue shy`) and start ear-licking/chupa beats with the anchor
  `[wet mouth and tongue sounds]んっ……` before chaining compound plural tags:
  - Light kiss: `[soft kissing sound]ちゅっ……[lip smack]ちゅっ……`
  - Wet kiss / chupa: `[wet sucking and lip-smacking sounds]んむっ……[wet kissing sound]ちゅぱっ……[wet mouth sound and breathy sigh]はぁ……`
  - Wet ear-licking / slurp: `[wet mouth and tongue sounds]んっ……[wet licking and sucking sounds]れろっ……ちゅぱっ……ぺろっ……[wet sucking and slurping sounds]じゅるっ……ちゅるっ……[wet mouth sound and breathy sigh]はぁ……` (or `[audible swallow]ごくん……`)
  - Short rhythmic burst: `[accompanied by continuous wet mouth sounds]` + `[rhythmic wet mouth sounds]` (keep brief; for longer natural licking/chupa, chain `[wet licking and sucking sounds]` + `[wet sucking and slurping sounds]` instead so it does not turn mechanical)
  - Keep sigh spacing natural (every ~8–10 s, not every 2–3 s) and avoid stacking extra mood
    adjectives (`sweet, gentle, …`) right before `れろっ` / `ぺろっ`, which can make the model speak
    the kana aloud. Keep extended non-verbal licking on its own line separate from dialogue so wet
    sounds do not bleed over words.
  - Never end a line on a bare wet sound tag (it can clip or trigger cut-ending retries); finish
    with a sigh or short word (`はぁ……`, `……好きだよ。`), and include at least some spoken kana
    (`say` rejects tag-only lines). Keep the spoken kana (without `[...]` or `<...>` tags) in the
    matching chat line so chat stays aligned with the speech bubble. Do not wrap wet onomatopoeia
    like `れろっ` in `<slow>`.

```bash
pnpm plugin run echan say --wait "[囁き][gentle, breathy]ねえ、[soft inhale]<slow>目を閉じて。</slow>" --cue pat
pnpm plugin run echan say --wait "<soft>[soothing half-whisper, hypnotic, dreamy]<slow>じゅう……[pause]きゅう……[pause]はち……</slow>[soft breathy exhale][trailing into a whisper]ゆっくり、沈んでいこうね……</soft>" --cue sleepy
pnpm plugin run echan say --wait "<soft>[intimate, breathy][soft inhale][wet kissing sound]んちゅっ……[wet mouth sound and breathy sigh]はぁ……[wet mouth and tongue sounds]んっ……[wet licking and sucking sounds]れろっ……ちゅぱっ……ぺろっ……[wet mouth sound and breathy sigh]はぁ……好きだよ。</soft>" --cue shy
```

E-chan sends the following text to Irodori automatically. The English tags stay in place.

```text
<whisper>[gentle, breathy]ねえ、[soft inhale]<slow>目を閉じて。</slow></whisper>
```

Send only `ねえ、目を閉じて。` in chat. `--cue pat` changes the avatar gesture and keeps the whisper.

### Drama-3-Japanese

Use Japanese tags for one speaker. Try `[耳元で]`, `[吐息]`, `[息を吸う音]`, `[息を吐く音]`,
`[照れながら]`, `[くすくす笑い]`, `[眠そうに]`, `[ゆっくりと]`, `[少し間を置いて]` or
`[一呼吸おいて]`. Keep sounds with the words. A tag after the last stop can become a separate
take. Use the [official list](https://huggingface.co/Aratako/Drama-3-Japanese/blob/main/TAG_LIST.md)
for other tags. Invented tags may be read aloud.

```bash
pnpm plugin run echan say --wait "[囁き]ねえ、[吐息]ゆっくり休んでね。"
```

### Irodori-TTS v4.1

Stick to the configured voice tags above. E-chan converts them to emoji. Skip v5 and Drama effects.

---
name: echan
description: Move the E-chan desktop avatar (echan) during a session — play an expression or gesture cue that fits what you say, change her outfit or pose, show a line in her dialogue box, or pose any Live2D parameter directly. Use when E-chan's desktop app is running and you want her to react, when the user asks her to make a face, wave, nod, change clothes, or look somewhere, or to check her pose with a snapshot.
---

# E-chan avatar

Run every command as `pnpm plugin run echan <command>` in kyoten, or `node <clone>/cli/echan.js
<command>` elsewhere. Exit 0 is done; exit 1
prints `Error:` and a `Fix:` line with the valid values (retry once with them); exit 3 means the
app is not running (skip the avatar; `avatar on` starts her, only when asked).

Hooks already move her on their own: `focus` while tools run, `worried` on a failed tool, `idle`
at the end of a turn, and voice tags drive her face while she speaks (or her dialogue box when
the voice is off). Add a cue only when
it adds something, about once per reply. In full control mode (`control on`) hooks stay silent
and `say` plays the cue with the line (see below).

## Cue level (use these first)

| Command                                | Effect                                                      |
| -------------------------------------- | ----------------------------------------------------------- |
| `cue <name> [--for <s>]`               | Play one cue (fades in, back to idle after it)              |
| `send '{"cues":["surprised","smug"]}'` | Up to 4 cues in a row                                       |
| `state outfit=pop arms=up`             | Persistent props (stay until changed)                       |
| `look user` · `look cursor`            | Where she looks: cursor user screen left right up down away |
| `text "やっほー" [--for <s>]`          | A line in her dialogue box, no voice (≤ 200 chars)          |
| `cues`                                 | List cue names with descriptions                            |

Cues: `idle` rest · `neutral` · `smile` · `gentle` praise or comfort · `sad` · `angry` pout ·
`surprised` · `shy` · `sleepy` · `flustered` · `teasing` the user's mistake · `smug` · `proud` her
own result · `sigh` a repeated problem · `whisper` · `worried` · `think` · `focus` working · `nod` ·
`shake` · `pat` · `blep` tongue out · `wink` · `yawn` · `talk` babbling.

States: `outfit` default / kareshirt / pop · `arms` down / up · `paws` off / on (needs arms=up and
outfit=kareshirt; set together) · `tongue` in / out · `ears` normal / droop.

## Direct level (full control)

Values are clamped to the rig's ranges; `rig` lists all 77 parameters.

```bash
pnpm plugin run echan params ParamAngleX=15 ParamEyeLOpen=0.3 --fade 0.3 --hold 3
pnpm plugin run echan release            # give every held parameter back
pnpm plugin run echan expression smug    # or none
pnpm plugin run echan clip Nod           # Idle Blink Nod Shake Talk
pnpm plugin run echan send '{"op":"timeline","duration":2,"tracks":{"ParamAngleZ":[[0,0],[0.5,12,"easeOut"],[2,0]]}}'
pnpm plugin run echan send '{"op":"define","cue":"peek","spec":{"description":"peeks at the user","look":"user","params":{"ParamAngleZ":-10},"duration":2},"save":true}'
```

Main ranges: `ParamAngleX` −30..30 (turn), `ParamAngleY` −20..20 (nod), `ParamAngleZ` −15..15
(tilt), `ParamBodyAngleX/Y/Z` −10..10, `ParamEyeLOpen`/`ParamEyeROpen` 0..2 (1 open),
`ParamEyeBallX/Y` −1..1, `ParamBrowLY`/`ParamBrowRY` −1..1, `ParamMouthOpenY` 0..1,
`ParamMouthForm` −1..1 (frown..smile), `ParamCheek` 0..1 (blush). Easings: linear easeIn easeOut
easeInOut step. `define … save` makes a pose one cue name for later turns.

## Full control mode (ASMR, readings, manual lines)

When you want exact control of voice, bubble, and cue line by line (the automatic tagger suits
daily work, not whispered scripts), pause the hooks and drive each line yourself. For a whole
whispered or reading script — one `say --wait` line per turn, with the tagless line as the chat
reply — follow the `asmr` skill. The raw commands:

```bash
pnpm plugin run echan control on                                  # hooks go silent
pnpm plugin run echan say "[囁き]しーっ……お耳元でお話ししてあげるね。" --wait
pnpm plugin run echan say "[囁き]ねえ、聞こえてる？" --cue pat       # override the tag's cue
pnpm plugin run echan control off                                 # back to automatic mode
```

- `control on` stops automatic replies, summaries, progress notes, dialogue box, and hook cues;
  `control off` (or `echan off`) brings them back. While it is on, reply in chat with the plain
  line and let `say` do the voice, bubble, and cue.
- `say` speaks the line exactly as written with its leading `[tag]` on every sentence — no
  tagger, no summary. The tagless text appears in the bubble and the tag's cue plays when the
  line's audio starts; `--cue <name>` overrides the cue, `--cue none` plays none. The tag must be
  one of the configured voice tags (`[囁き]`, `[優しく]`, `[甘えるように]`, …) or, on Irodori-TTS
  v5, a lower-case English free-form tag (`[gentle, breathy]`); an unknown tag is refused with
  the valid list. Inside the line, Irodori-TTS v5 takes its lower-case English
  free-form tags (`[gentle, breathy]`, `[soft inhalation]`, `[pause]`) and scoped tags
  (`<soft>…</soft>`, `<slow>…</slow>`, `<emphasis>…</emphasis>`), and Drama-3-Japanese its
  Japanese inline tags (`[吐息]`, `[照れながら]`, `[くすくす笑い]`); the bubble shows only the
  spoken words. The `asmr` skill has the per-engine tag lists and the session loop.
- `--wait` returns when the line finishes speaking (use it as the timer between lines). `say`
  needs `control` and `voice` on and starts a stopped daemon or engine by itself; a new `say`
  interrupts the line playing.

## Check what you did

`pnpm plugin run echan snapshot <out.png> --scale 0.5` saves a transparent PNG of her pose;
look at it before telling the user a pose is right. `status` prints the current cue, states, and
every parameter value as JSON.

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

## Direct rig controls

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

For requested ASMR, readings and timed speech, **follow the `asmr` skill**. For one spoken
line with voice already on, run these commands in order, one at a time.

```bash
pnpm plugin run echan voice status
pnpm plugin run echan control on
pnpm plugin run echan say --wait "[囁き]ねえ、聞こえてる？" --cue pat
pnpm plugin run echan control off
```

While control is on, automatic speech and hook cues pause. Send the words alone in chat,
then run `say --wait` with the tags. The avatar handles the bubble and cue. A configured
leading voice tag repeats each sentence. Native engine tags stay where written. Omit
`--cue pat` to use the tag's cue, or use `--cue none` to suppress it. Wait for `say done`
before the next line. On cancellation run `pnpm plugin run echan voice stop`. Always finish
with `pnpm plugin run echan control off`, including on error.

## Check what you did

`pnpm plugin run echan snapshot <out.png> --scale 0.5` saves a transparent PNG of her pose;
look at it before telling the user a pose is right. `status` prints the current cue, states, and
every parameter value as JSON.

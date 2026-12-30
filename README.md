# echan

**English** · [日本語](README.ja.md) · [繁體中文](README.zh-TW.md)

E-chan's voice and Live2D desktop avatar for coding agents (`Claude Code`, `Codex`, `agy`, `dsh`,
and [kyoten](https://github.com/shino369/kyoten)). Voice speaks the agent's replies locally with
Drama-3-Japanese or Irodori-TTS. The
avatar sits on your desktop as a transparent, always-on-top Live2D window with vowel lip sync, a
dialogue box, and reactions to the agent's work. Voice and avatar switch on and off independently.

[Quick start](#quick-start) · [Voice and avatar](#voice-and-avatar) · [Control](#control) ·
[Agent CLIs](#agent-clis) · [Bring your own model](#bring-your-own-model-and-voice)

<p align="center">
  <img src="docs/preview.webp" width="480" alt="E-chan beside a terminal where an agent fixed failing tests; she leans toward it, raises her fists, and winks smugly, saying おじさん、テスト全部通ったよ♡ えらいでしょ？ in her dialogue box">
</p>

Download the E-chan and Emma (GPTちゃん, 白竜のエマ) models separately from the official releases
for personal, non-commercial use on your own machine (see [LICENSE](LICENSE)). You can also
import your own
[live2d-from-image](https://github.com/shino369/live2d-from-image) export.

Design: [docs/design.md](docs/design.md) · Avatar internals: [docs/avatar.md](docs/avatar.md) ·
Voice internals: [docs/voice.md](docs/voice.md).

## Demo

https://github.com/user-attachments/assets/6e03bd7e-e33c-4885-ba8d-2cfbea1d484d

## Highlights

- **Transparent, always-on-top Live2D avatar** — vowel lip sync, timed dialogue box, click-through
  on empty pixels, drag/resize/tray controls, and automatic reactions while your agent runs tools or
  finishes a turn.
- **Local Japanese voice** — powered by [speech.cpp](https://github.com/nyosegawa/speech.cpp)
  ([docs/voice.md](docs/voice.md)) with Drama-3-Japanese or Irodori-TTS weights, persona voice
  tags, and spoken-Japanese rewrites.
- **Two-tier agent control** — short cue names (`echan cue teasing`, `echan state outfit=pop`) that
  small models can drive reliably, plus direct control of any rig parameter, expression, clip, or
  timeline.
- **Four independent modes** — run voice + avatar, voice only, avatar only, or both off.
- **Local-only IPC** — per-user Unix socket (mode 0600) or Windows named pipe authenticated with a
  per-user `auth.token`. No TCP port and no hosted service.
- **Bring your own model & voice** — install E-chan v2.3 and Emma with `echan fetch`, or
  bring any [live2d-from-image](https://github.com/shino369/live2d-from-image) WebGL export and
  custom reference audio.

## Requirements

- Node.js 24 or later and pnpm 12 (`corepack enable`)
- macOS or Windows 11 (Linux should work, untested; with umask 0002, run `echan setup` again after
  each `git pull`, since hooks refuse clone files a group can write)
- Voice: [speech.cpp](https://github.com/nyosegawa/speech.cpp) with Drama-3-Japanese or Irodori-TTS
  weights; install the engine with `echan voice install` ([docs/voice.md](docs/voice.md))
- `ffplay` (ffmpeg) for voice without the avatar

## Quick start

```bash
git clone https://github.com/shino369/echan.git && cd echan
pnpm install
node cli/echan.js fetch          # install missing models (E-chan v2.3 and Emma)
node cli/echan.js voice install  # speech.cpp engine via its official installer (skip if installed)
node cli/echan.js setup          # checks each requirement, with Fix lines if anything is missing
node cli/echan.js avatar on      # show the selected avatar (and/or: voice on)
node cli/echan.js install        # hooks and skills for Claude Code, Codex, agy
```

`fetch` installs E-chan (`model-v2.3`) and Emma (`v0.3.9`), skipping any installed models. It
checks each download’s size and SHA-256 against [assets.json](assets.json) and leaves existing
model folders and your current selection unchanged.

To switch to Emma, run `node cli/echan.js model Emma` or choose **Model → Emma** in the tray.
Her default outfit is **lily**. Choose **nightfall** or **nidone** under **Outfit** to change it.
The **Follow cursor** toggle controls whether Emma watches the pointer. It’s on by default.

To install just one model, use `fetch --model emma` or `fetch --model echan`. Without `--model`,
`--file` and `--force` apply only to E-chan.

`voice install` downloads speech.cpp's official installer (`install.ps1` or `install.sh`) and runs
it; `--version X.Y.Z` picks a release and `--no-modify-path` leaves `PATH` alone. Irodori weights
download on first `voice on`; Drama-3 is a manual download (see [docs/voice.md](docs/voice.md)).

## Commands

`node cli/echan.js help` lists every command, and `node cli/echan.js voice help` the engine
commands. [docs/cli.md](docs/cli.md) has both, generated from that help (`pnpm docs:cli`). In a
kyoten workspace, run them as `pnpm plugin run echan <command>`.

## Bring your own model and voice

Import any [live2d-from-image](https://github.com/shino369/live2d-from-image) single-file WebGL
viewer, or a standard Live2D Cubism model package (`.model3.json` + `.moc3`, v1–v6), instead of
running `fetch`:

```bash
node cli/echan.js import <path/to/Model.html> --model3 <path/to/layout.model3.json>
node cli/echan.js import <path/to/cubism-model-folder | path/to/model.model3.json>
```

`import` writes the runtime, the rig, and `rig.json` into `models/avatars/<name>/` in the data
folder (macOS `~/Library/Application Support/echan/models/avatars/`, Windows
`%APPDATA%\echan\models\avatars\`; the name comes from the source unless `--name <name>` is
given), selects it in `config.json`, and reloads a running app. `--model3` gives a viewer's clips
their names; `--out <dir>` writes straight to a folder without changing the selection. `fetch`
installs E-chan in `<data>/model/` and Emma in `<data>/models/avatars/Emma/`.

Switch models from the tray's **Model** menu or `node cli/echan.js model <name>` (`model` alone
lists installed models and the active one). The tray's **Import** menu picks a model folder,
viewer HTML, or voice sample in the OS file dialog and runs the same import; **Open models
folder** opens `models/` (holding `avatars/` and `voices/`) to add or delete folders by hand.

A standard Live2D Cubism package (`.model3.json` + `.moc3`, v1–v6, with its textures and optional
motions, expressions, physics, pose, and user data; files must stay inside the model folder) is
converted to PSD2Live's P2LRT format at import time: parameters, deformers, blend shapes, draw
order, masks, glue, physics, clips, expressions, pose, hit areas, and textures. The MIT PSD2Live
runtime bundled with echan (`src/tools/cubism/runtime/`) plays it, so no viewer HTML is needed.
Cubism 5 moc3 v6 offscreen render groups are not mapped yet.

A model without its own `motions.json` there receives a minimal motion set (idle plus one cue per
expression).

In Japanese mode, import a custom voice with `node cli/echan.js voice import <audio>` or
**Import → Voice sample…** in the tray. Drama-3 needs a transcript unless the running engine
can transcribe the sample. The file is saved as `models/voices/<name>.voice.gguf` (or use
`--out <file>`). Select it with `node cli/echan.js voice voice <name>` or **Speaking voice**.
Adding `--use` during import activates it and reloads a running engine.

## Voice and avatar

```bash
node cli/echan.js voice on     # speak replies (starts the engine; see: echan voice help)
node cli/echan.js avatar on    # show her on the desktop (starts the app)
node cli/echan.js voice off    # or avatar off; any of the four mixes works
```

| voice | avatar | A reply                                           | Tool calls      |
| ----- | ------ | ------------------------------------------------- | --------------- |
| on    | on     | spoken through her: lip sync, timed dialogue box  | focus / worried |
| on    | off    | spoken through `ffplay`                           | nothing         |
| off   | on     | one or two dialogue-box lines with a matching cue | focus / worried |
| off   | off    | nothing                                           | nothing         |

Hooks hand each event to a small background process (the daemon), which speaks one reply at a time:
a new reply stops the one playing. With voice on and the engine stopped, it starts the engine first
(that reply waits for the model to load; after a failed start it waits a minute before trying again,
using the dialogue box meanwhile). `node cli/echan.js daemon status` inspects it. Voice settings
live in `src/voice/config.json` (git-ignored); see [docs/voice.md](docs/voice.md).

When Claude Code or Codex sends `PermissionRequest`, E-chan plays her `approval` cue and says a
fixed line for the tool type without a model call. Codex can review a request automatically
without showing a prompt, so she says 「おじさん、コマンドの許可を確認中だよ」 for a command.
Claude Code and the native DSH plugin use 「おじさん、コマンドの許可待ちだよ」. agy has no
approval hook. With the avatar and dialogue box enabled, the full line appears even if voice
is off, the engine is starting, or synthesis fails before playback.

### Full control mode

For scripts where the automatic tagger gets in the way (whispered ASMR, readings), pause the
hooks and drive each line yourself: `echan control on` makes the daemon ignore reply, progress,
and avatar hook events, and `echan say "[囁き]しーっ……" --wait` speaks the line as written with its
leading voice tag (no tagger, no summary). Its tagless text appears in the dialogue box and the
tag's cue plays with the audio; `--cue <name>` overrides the cue. Inside the line, Irodori-TTS v5
takes its English free-form and scoped tags (`[gentle, breathy]`, `[soft inhalation]`,
`<soft>…</soft>`), and Drama-3-Japanese its Japanese inline tags (`[吐息]`, …); the dialogue box
shows only the spoken words. `echan control off` (or `echan off`) resumes automatic mode. The
[asmr skill](skills/asmr/SKILL.md) walks an agent through a whole script session; details:
[docs/voice.md](docs/voice.md#full-control-mode-asmr-readings-manual-lines).

### Upgrading to approval notifications

1. For standalone hooks, repeat your original `node cli/echan.js install` command with the same
   scope and harnesses. For kyoten, update kyoten first, then refresh the copied hook and skills
   as described below. Trust the new Codex hook with `/hooks` and restart DSH if you use it.
2. In the updated echan clone, run `node cli/echan.js daemon stop`. The next event starts the new daemon.
3. If the avatar is running, run `node cli/echan.js avatar off`, wait for it to quit, then run
   `node cli/echan.js avatar on` to load the new cue.

## Using her

- Drag her to move; scroll the mouse wheel over her to resize (50–400 %); the window keeps its
  bottom-right corner.
- Click her head to pat her, click elsewhere and she turns shy, double-click to surprise her.
- Right-click her, or use the tray / menu bar icon, to open the [avatar menu](#avatar-menu) below.
- Empty pixels let clicks pass through to the windows behind her.
- Position, size, outfit, and switches are saved in `state.json` in the data folder.

### Avatar menu

Right-click E-chan or click the tray / menu bar icon to open the avatar menu.

<img src="./docs/images/avatar-menu.png" alt="E-chan's avatar menu" width="260" />

- **Voice**, **Speech bubble**, and **Progress notes** toggle speech, the dialogue box, and mid-task
  progress notes.
- **Summary settings…** opens the reply-summary window shown below.
- **Model** changes the avatar. **Voice language** selects Japanese, English or Mandarin.
  With voice on, the first English or Mandarin selection offers [guided setup](docs/voice.md#first-use).
  Japanese stays the default. Caption-only use needs no voice downloads.
- **Voice model** and **Speaking voice** follow the selected language. In Japanese,
  choose a downloaded model and a compatible voice. In English and Mandarin, these
  menus show the fixed model and voice for speech and for
  [manual whispers](docs/voice.md#voice-language). Switching languages keeps your Japanese
  selections.
- **Hook reactions**, **Mute**, **Follow cursor**, **Outfit**, and **Size** control her reactions
  and look; **Hide E-chan** hides the window.
- **Lock position**, **Always click through**, and **Reset position** control the window.
- **Import** adds an avatar model folder, viewer HTML, or voice sample; **Open models folder** and
  **Open data folder** open their folders. **Quit E-chan** closes her.

**Summary settings…** lets each harness use **Automatic** (the harness’s own model) or a chosen
model and model ID for reply summaries in speech bubbles and voice. **Reset** restores one row’s
defaults, and **Save** applies changes to new replies; DSH can also use a saved profile. See
[Summary models by harness](docs/voice.md#summary-models-by-harness) for defaults, model IDs,
and alias behavior.

<img src="./docs/images/summary-settings.png" alt="Summary settings window" width="560" />

## Control

```bash
node cli/echan.js cue teasing                 # a predefined cue (echan cues lists them)
node cli/echan.js state outfit=pop arms=up    # persistent props
node cli/echan.js params ParamAngleX=15 --fade 0.3 --hold 3
```

`node cli/echan.js help` lists every command; [skills/echan/SKILL.md](skills/echan/SKILL.md) is the
agents' guide to cues, states, and direct controls, [skills/asmr/SKILL.md](skills/asmr/SKILL.md)
covers line-by-line ASMR and reading sessions, and [docs/avatar.md](docs/avatar.md) documents the
protocol. Exit codes: `0` done, `1` refused or failed (with a `Fix:` line naming valid values),
`2` usage error, `3` app not running.

Cues, looks, states, voice-tag, and hook mappings are defined in [motions.json](motions.json). Cues
an agent defines with `{"op":"define",…,"save":true}` are saved to `motions.user.json` in the data
folder.

The app and daemon listen only on per-user Unix sockets (mode 0600) or, on Windows, per-user named
pipes, authenticated with a per-user `auth.token` in the data folder. There is no TCP port.

## Agent CLIs

```bash
node cli/echan.js install                 # asks: global (every project) or this project
node cli/echan.js install --harness claude,codex --scope global
node cli/echan.js uninstall --scope global
```

| CLI         | Global                                        | Project                                                     |
| ----------- | --------------------------------------------- | ----------------------------------------------------------- |
| Claude Code | `~/.claude/settings.json`, `~/.claude/skills` | `.claude/settings.local.json`, `.claude/skills`             |
| Codex       | `$CODEX_HOME/hooks.json`, `skills`            | `.codex/hooks.json`, `.agents/skills` (trust with `/hooks`) |
| agy         | not offered yet                               | `.agents/hooks.json`, `.agents/skills`                      |
| dsh         | `$DSH_HOME/cordis.patch.yml`                  | Use a [launch overlay](docs/voice.md)                       |

Global `install` and `uninstall` automatically include DSH when `$DSH_HOME` (default
`~/.dsh`) is an existing directory. Project scope skips DSH. To register the native
plugin before the first DSH launch or target DSH alone, run
`node cli/echan.js install --harness dsh --scope global`. Restart DSH to load the
plugin for all profiles. No Claude hooks or custom build are needed. Run
`node cli/echan.js uninstall --harness dsh --scope global` to remove it.

Every file `install` edits is backed up first (`<file>.echan-backup-<time>`), invalid JSON is left
untouched, and `uninstall` removes only echan's own entries and skill copies.

The installed hooks run `hooks/echan/hook.js` from the clone, so `git pull` and `pnpm install` in
the clone update them. The skills are copies with their command examples rewritten to
`node "<clone>/cli/echan.js"`: run `install` again to refresh them.

In a [kyoten](https://github.com/shino369/kyoten) workspace (a folder with `.kyoten/`), add echan
as a kyoten plugin instead (below):
For shell hooks, `install` warns first and installs there only when you confirm or pass `--yes`.

While the avatar is on, each prompt also reminds the agent what it can make her do: one line listing
the cue names and state options of her active motion set (the model's own `motions.json`, else the
clone's), the `cue`, `state`, `text`, and `params` commands, and `cues` and `rig` to inspect them
(`UserPromptSubmit` in Claude Code and Codex, a turn's first `PreInvocation` in agy).

## kyoten hook and skill

```bash
pnpm plugin add --url shino369/echan --hook echan --skill echan asmr   # or --dir <echan>
pnpm plugin run echan setup --clone <dir>   # an existing clone, or where to clone it
pnpm plugin run echan fetch                 # install missing models (E-chan v2.3 and Emma)
pnpm plugin run echan voice on              # and/or avatar on
```

For stock DSH, run `pnpm plugin run echan install --harness dsh --scope global` and
restart DSH. kyoten already manages the other CLI hooks, so `install` refuses those
on this path. The prompt reminder
comes through kyoten's `prompt` plugin event and names `pnpm plugin run echan <command>`, and
Claude Code and Codex approval prompts use kyoten's `approval` event (DSH announces its own approval
prompts through the native plugin above); a kyoten version older than those events rejects
`hook.json`, so update kyoten first.

kyoten forwards the fields supplied by the DSH bridge. To follow the model selected in the
current session, install the native plugin above. If an older bridge sends reply text without
`dsh_model`, you can also set **Summary settings… → DSH → DSH profile** to an existing profile
such as `web`. This uses the profile's saved default. Without either, E-chan uses the opening
sentences.

The hook is silent and fail-open, and returns in about 60 ms. The skills teach agents the avatar
commands and the ASMR script flow, run as `pnpm plugin run echan <command>`.

The plugin copies only the hook and the skills; the app, the daemon, and the voice engine run from
the clone. To update, run `git pull` and `pnpm install` in the clone. To refresh the copies too, run
`pnpm plugin remove --hook echan --skill echan asmr`, then the `plugin add` line again.

## Windows notes

- `pnpm install`, `node cli/echan.js …`, and `pnpm start` work the same on Windows 11. The local
  endpoints are per-user named pipes scoped with the `auth.token` prefix
  (`\\.\pipe\echan-<user>-<token-prefix>` for the app and
  `\\.\pipe\echan-<user>-<token-prefix>-d` for the daemon), using the bearer token stored in
  `%APPDATA%\echan\auth.token`.
- The voice engine's default path is
  `%USERPROFILE%\AppData\Local\Programs\speech.cpp\current\speech.exe`; set `"speech"` in
  `src/voice/config.json` to use another path.
- If `ffplay` is not on the `PATH` of the session that starts the daemon, voice without the avatar
  cannot play; install ffmpeg (`winget install Gyan.FFmpeg`), open a new terminal, and run
  `node cli/echan.js daemon stop` so the next hook restarts it.
- `fetch` and `pack-model` use the `tar` binary that ships with Windows 10 and later.

## Development

```bash
pnpm check    # format, lint, typecheck, unit tests with coverage (95 % floor), e2e
pnpm test     # unit tests only
pnpm test:e2e # Playwright against Electron; needs an imported model (or ECHAN_E2E_MODEL)
```

[CI](.github/workflows/test.yml) runs typecheck, ESLint, Prettier, and the unit suite with a 95 %
coverage floor on Linux and Windows. Playwright/Electron E2E tests require an imported model and are
run locally after `node cli/echan.js fetch` (or with `ECHAN_E2E_MODEL`).

### Releasing the model (maintainer)

```bash
node cli/echan.js pack-model --model echan --version 2.3 --out /tmp   # pins name, size, SHA-256 in assets.json
gh release create model-v2.3 /tmp/echan-model-2.3.tar.gz -R shino369/echan
node cli/echan.js pack-model --model Emma --version 0.3.9 --out /tmp
```

Attach `emma-model-0.3.9.tar.gz` to the app release `v0.3.9`. Commit the updated `assets.json`
so `fetch` can verify both archives.

## License

The program (desktop app, CLI, hooks, skill, motion set, tests, and docs) is MIT. The E-chan and
Emma models and artwork, app icons (`assets/`), README preview (`docs/preview.webp`), and demo
videos are for personal, non-commercial use on your own machine only. shino369 reserves all rights
to these works. ZipZipPipe retains the rights to the original character designs. E-chan is not an
official Google character. OpenAI has no affiliation with Emma and does not endorse her.
The bundled Yusei Magic and LXGW WenKai TC fonts (OFL 1.1) and imported PSD2Live runtime (MIT)
keep their own licenses. See [LICENSE](LICENSE).

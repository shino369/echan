# echan

<p align="center">
  <img src="docs/preview.webp" width="480" alt="E-chan beside a terminal where an agent fixed failing tests; she leans toward it, raises her fists, and winks smugly, saying おじさん、テスト全部通ったよ♡ えらいでしょ？ in her dialogue box">
</p>

E-chan's voice and body for coding agents. Voice: the agent's replies spoken by a local
Drama-3-Japanese or Irodori-TTS engine (from kyoten-voice). Avatar: a transparent, always-on-top
Live2D window with vowel lip sync, a dialogue box, and reactions to the agent's work, controlled
with short cue names (for small models) or any rig parameter. Voice and avatar switch on and off
independently.

The E-chan model is not in this repository: it is a release asset under personal-use terms
(see [LICENSE](LICENSE)), or you bring your own live2d-from-image export.

Design: [docs/design.md](docs/design.md) · avatar internals: [docs/avatar.md](docs/avatar.md) ·
voice internals: [docs/voice.md](docs/voice.md).

## Requirements

- Node.js 24 or later and pnpm (`corepack enable`)
- macOS or Windows 11 (Linux should work, untested; with umask 0002, run `echan setup` again
  after each `git pull`, since the hooks refuse clone files a group can write)
- Voice: [speech.cpp](docs/voice.md) with Drama-3-Japanese or Irodori-TTS weights
- `ffplay` (ffmpeg) for voice without the avatar

## Setup

```bash
git clone https://github.com/shino369/echan && cd echan
pnpm install
node cli/echan.js fetch          # the E-chan model (checked against assets.json)
node cli/echan.js setup          # checks, with a Fix line for anything missing
node cli/echan.js voice on       # and/or: avatar on
node cli/echan.js install        # hooks and skill for Claude Code, Codex, agy
```

Bring your own model instead of `fetch`:

```bash
node cli/echan.js import <path/to/Model.html> --model3 <path/to/layout.model3.json>
```

`import` writes the runtime, the rig, and `rig.json` to the model folder (macOS
`~/Library/Application Support/echan/model/`, Windows `%APPDATA%\echan\model\`). `--model3`
gives the clips their names. A model without its own `motions.json` there gets a minimal motion set
(idle, one cue per expression). Bring your own voice with `node cli/echan.js voice import <audio>`
and pick it with `voice voice <name>`.

## Using her

- Drag her to move; the mouse wheel over her resizes (50–200 %); the window keeps its bottom-right
  corner.
- Click her head to pat her, click elsewhere and she turns shy, double-click to surprise her.
- Right-click her, or use the tray / menu bar icon: voice on or off, Voice model and Speaking voice
  (only models already downloaded, and voices made for the current model), show or hide,
  dialogue box, hook reactions, mute, outfit, size, lock position, always click through, reset
  position, quit.
- Empty pixels let clicks through to the windows behind her.
- Position, size, outfit, and the switches are saved in `state.json` in the data folder.

## Control

`node cli/echan.js help` lists every command. Exit codes: 0 done, 1 refused (with a `Fix:` line
naming the valid values), 2 usage error, 3 app not running.

```bash
node cli/echan.js cue teasing                 # a predefined cue (echan cues lists them)
node cli/echan.js state outfit=pop arms=up    # persistent props
node cli/echan.js look user
node cli/echan.js text "やっほー、おじさん♡"     # dialogue box line without voice
node cli/echan.js params ParamAngleX=15 --fade 0.3 --hold 3
node cli/echan.js send '{"op":"timeline","duration":2,"tracks":{"ParamAngleZ":[[0,0],[0.5,12,"easeOut"],[2,0]]}}'
node cli/echan.js snapshot pose.png --scale 0.5
```

The cues, looks, states, voice-tag and hook mappings are in [motions.json](motions.json). Cues an
agent defines with `{"op":"define",…,"save":true}` go to `motions.user.json` in the data folder.

The app listens only on a per-user Unix socket (mode 0600) or, on Windows, a per-user named pipe.
There is no TCP port.

## Voice and avatar

```bash
node cli/echan.js voice on     # speak replies (starts the engine; voice setup: voice help)
node cli/echan.js avatar on    # show her (starts the app)
node cli/echan.js voice off    # or avatar off; any of the four mixes works
```

| voice | avatar | A reply                                           | Tool calls      |
| ----- | ------ | ------------------------------------------------- | --------------- |
| on    | on     | spoken through her: lip sync, timed dialogue box  | focus / worried |
| on    | off    | spoken through ffplay                             | nothing         |
| off   | on     | one or two dialogue-box lines with a matching cue | focus / worried |
| off   | off    | nothing                                           | nothing         |

Hooks hand each event to a small background process (the daemon), which speaks one reply at a
time: a new reply stops the one playing. With voice on and the engine stopped, it starts the
engine first (that reply waits for the model to load; after a failed start it waits a minute
before trying again, using the dialogue box meanwhile). `node cli/echan.js daemon status` shows it. The voice
settings are kyoten-voice's, in `src/voice/config.json` (git-ignored); see
[docs/voice.md](docs/voice.md).

## Agent CLIs (from the clone)

```bash
node cli/echan.js setup                   # checks, with a Fix line for anything missing
node cli/echan.js install                 # asks: global (every project) or this project
node cli/echan.js install --harness claude,codex --scope global
node cli/echan.js uninstall --scope global
```

| CLI         | Global                                        | Project                                                     |
| ----------- | --------------------------------------------- | ----------------------------------------------------------- |
| Claude Code | `~/.claude/settings.json`, `~/.claude/skills` | `.claude/settings.local.json`, `.claude/skills`             |
| Codex       | `$CODEX_HOME/hooks.json`, `skills`            | `.codex/hooks.json`, `.agents/skills` (trust with `/hooks`) |
| agy         | not offered yet                               | `.agents/hooks.json`, `.agents/skills`                      |
| dsh         | through your Claude hooks bridge              | same                                                        |

Every file install changes is backed up first (`<file>.echan-backup-<time>`), a file that is not
valid JSON is left alone, and uninstall removes only echan's own entries and skill copy.

In a kyoten workspace (a folder with `.kyoten/`), add echan as a kyoten plugin instead (below):
`install` warns first and installs there only when you confirm or pass `--yes`.

While the avatar is on, each prompt also reminds the agent what it can make her do: one line with
the cue names and state options of her motion set (the model's own `motions.json`, else the
clone's), the `cue`, `state`, `text`, and `params` commands, and `cues` and `rig` to list
them (`UserPromptSubmit` in Claude Code and Codex, a turn's first `PreInvocation` in agy).

## kyoten hook and skill

```bash
pnpm plugin add --url shino369/echan --hook echan --skill echan   # or --dir <echan>
pnpm plugin run echan setup --clone <dir>   # an existing clone, or where to clone it
pnpm plugin run echan voice on              # and/or avatar on
```

kyoten wires the hook into its CLIs itself, so `install` refuses on this path. The prompt reminder
comes through kyoten's `prompt` plugin event and names `pnpm plugin run echan <command>`; a kyoten
older than that event rejects this hook.json, so update kyoten first.

The hook is silent and fail-open, and returns in about 60 ms. The skill teaches agents the avatar
commands, run as `pnpm plugin run echan <command>`.

## Windows notes

- `pnpm install`, `node cli/echan.js …`, and `pnpm start` work the same. The endpoints are the
  named pipes `\\.\pipe\echan-<user>` (app) and `\\.\pipe\echan-<user>-d` (daemon).
- The voice engine's default path is
  `%USERPROFILE%\AppData\Local\Programs\speech.cpp\current\speech.exe`; set `"speech"` in
  `src/voice/config.json` for another one.
- If `ffplay` is not on the `PATH` of the session that starts the daemon, voice without the avatar
  cannot play; install ffmpeg (`winget install Gyan.FFmpeg`), open a new terminal, and run
  `node cli/echan.js daemon stop` so the next hook starts it again.
- `fetch` and `pack-model` use the `tar` that ships with Windows 10 and later.
- Windows 11 has not been checked on a real machine yet (transparency, the tray, the pipes, the
  installers).

## Releasing the model (maintainer)

```bash
node cli/echan.js pack-model --version 2.2 --out /tmp   # pins name, size, SHA-256 in assets.json
gh release create model-v2.2 /tmp/echan-model-2.2.tar.gz -R shino369/echan
```

Commit `assets.json` with the release, so `fetch` accepts exactly that file.

## Development

```bash
pnpm check    # format, lint, typecheck, unit tests with coverage (95 % floor), e2e
pnpm test     # unit tests only
pnpm test:e2e # Playwright against Electron; needs an imported model (or ECHAN_E2E_MODEL)
```

## License

The program is MIT. The E-chan model and artwork are not covered: all rights reserved by shino369,
based on ZipZipPipe's original character design. See [LICENSE](LICENSE).

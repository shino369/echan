# echan

E-chan's voice and body for coding agents. Voice: the agent's replies spoken by a local
Drama-3-Japanese or Irodori-TTS engine (from kyoten-voice). Avatar: a transparent, always-on-top
Live2D window with vowel lip sync, a dialogue box, and reactions to the agent's work, controlled
with short cue names (for small models) or any rig parameter. Voice and avatar switch on and off
independently.

The model is not in this repository. You import it from a live2d-from-image single-file viewer
(`Echan.html`), which holds the PSD2Live runtime and the rig.

Design: [docs/design.md](docs/design.md).

## Requirements

- Node.js 24 or later and pnpm (`corepack enable`)
- macOS or Windows 11 (Linux should work, untested)
- `ffplay` (ffmpeg) for voice without the avatar

## Setup

```bash
pnpm install
node cli/echan.js import <path/to/Echan.html> --model3 <path/to/layout.model3.json>
pnpm start
```

`import` writes the runtime, the rig, and `rig.json` to the app's model folder
(macOS `~/Library/Application Support/echan/model/`, Windows `%APPDATA%\echan\model\`). `--model3` gives the clips their names (Idle, Blink, Nod, Shake,
Talk). Run it again with `--force` after a new export.

## Using her

- Drag her to move; the mouse wheel over her resizes (50–200 %); the window keeps its bottom-right
  corner.
- Click her head to pat her, click elsewhere and she turns shy, double-click to surprise her.
- Right-click her, or use the tray / menu bar icon: show or hide, dialogue box, hook reactions,
  mute, outfit, size, lock position, always click through, reset position, quit.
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
time: a new reply stops the one playing. `node cli/echan.js daemon status` shows it. The voice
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

## kyoten hook and skill

```bash
pnpm plugin add --url shino369/echan --hook echan --skill echan   # or --dir <echan>
pnpm plugin run echan setup --clone <dir>   # an existing clone, or where to clone it
pnpm plugin run echan voice on              # and/or avatar on
```

kyoten wires the hook into its CLIs itself, so `install` refuses on this path.

The hook is silent and fail-open, and returns in about 60 ms. The skill teaches agents the avatar
commands, run as `pnpm plugin run echan <command>`.

## Windows notes

- `pnpm install` and `pnpm start` work the same. The control endpoint is
  `\\.\pipe\echan-<user>`.
- If `ffplay` is not on the `PATH` of the session that starts the daemon, voice without the avatar
  cannot play; install ffmpeg (`winget install Gyan.FFmpeg`) and open a new terminal.
- Windows 11 has not been checked on a real machine yet (transparency, the tray, the pipe).

## Development

```bash
pnpm check    # format, lint, typecheck, unit tests with coverage (95 % floor), e2e
pnpm test     # unit tests only
pnpm test:e2e # Playwright against Electron; needs an imported model (or ECHAN_E2E_MODEL)
```

## License

The program is MIT. The E-chan model and artwork are not covered: all rights reserved by shino369,
based on ZipZipPipe's original character design. See [LICENSE](LICENSE).

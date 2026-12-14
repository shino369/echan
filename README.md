# echan-desktop

E-chan as a desktop avatar: a transparent, always-on-top Live2D window that agents control. She
speaks through [kyoten-voice](https://github.com/shino369/kyoten-skills) with vowel lip sync and a
dialogue box, reacts to the agent's work through a kyoten hook, and takes either short cue names
(for small models) or any rig parameter (for full control).

The model is not in this repository. You import it from a live2d-from-image single-file viewer
(`Echan.html`), which holds the PSD2Live runtime and the rig.

Design: [docs/design.md](docs/design.md).

## Requirements

- Node.js 24 or later and pnpm (`corepack enable`)
- macOS or Windows 11 (Linux should work, untested)
- Optional: `ffplay` (ffmpeg), so kyoten-voice still speaks while the app is closed

## Setup

```bash
pnpm install
node cli/echan.js import <path/to/Echan.html> --model3 <path/to/layout.model3.json>
pnpm start
```

`import` writes the runtime, the rig, and `rig.json` to the app's model folder
(macOS `~/Library/Application Support/echan-desktop/model/`, Windows
`%APPDATA%\echan-desktop\model\`). `--model3` gives the clips their names (Idle, Blink, Nod, Shake,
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

## Voice (kyoten-voice)

In kyoten-voice's `config.json`:

```json
{
  "player": ["node", "<echan-desktop>/cli/echan.js", "play-pcm", "--rate", "{rate}"],
  "onChunk": ["node", "<echan-desktop>/cli/echan.js", "chunk"]
}
```

`play-pcm` plays the speech through her with lip sync. When the app is closed it hands the audio
to `ffplay`, so voice keeps working. `onChunk` (kyoten-voice with take events) shows each sentence
in the dialogue box as it is heard and plays the cue for its tag (`[からかうように]` → `teasing`).

## kyoten hook and skill

```bash
pnpm plugin add --dir <echan-desktop> --hook echan-avatar --skill echan-avatar
```

The hook moves her with the agent's work: `focus` while tools run, `worried` when a tool fails,
`idle` at the end of a turn. It is silent, gives up after 400 ms, and does nothing while she
speaks, while another cue plays, or when "Hook reactions" is off. The skill teaches agents the
commands, run as `pnpm plugin run echan-avatar <command>`, which finds the running app's CLI.

## Windows notes

- `pnpm install` and `pnpm start` work the same. The control endpoint is
  `\\.\pipe\echan-<user>`.
- Use `node` paths with forward slashes in kyoten-voice's `config.json`, for example
  `"C:/Users/<you>/Documents/GitHub/echan-desktop/cli/echan.js"`.
- If `ffplay` is not on the `PATH` of the session that runs kyoten-voice, the fallback cannot start;
  install ffmpeg (`winget install Gyan.FFmpeg`) and open a new terminal.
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

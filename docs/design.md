# echan — architecture

How the pieces fit together, and why. Usage is in the [README](../README.md); every command in
[cli.md](cli.md); the app and its protocol in [avatar.md](avatar.md); the voice engine, models, and
`<data>/config.json` (`tts` section) in [voice.md](voice.md).

## 1. Scope

One GitHub repository, `shino369/echan`, gives a coding agent a voice and a body:

- **Voice:** the agent's replies (and optional progress notes) spoken with Drama-3-Japanese or
  Irodori-TTS on a local engine, with persona tags, spoken rewrites, and take checking.
- **Avatar:** E-chan as a transparent, always-on-top Live2D desktop pet, with lip sync, a dialogue
  box, hook reactions, and a cue protocol that small models can drive.
- **Either or both:** voice and avatar switch on and off independently (§4).
- **Two install paths:** clone the repo and run `echan install` for Claude Code, Codex, Antigravity
  CLI (`agy`), or DeepSeek Harness (`dsh`); or add it as a kyoten plugin (§7).

### Out of scope

- npm publishing, `npx`, or a packaged (signed) `.app` / `.exe`. Users run from a clone.
- A hosted service or any network access beyond the local engine and the agent CLIs the user
  already uses (and GitHub, for the model release, and speech.cpp's installer when installing
  the engine).
- Other avatars' formats. Bring-your-own covers another live2d-from-image export and standard
  Live2D Cubism packages (`.model3.json` + `.moc3`) (§8); non-Live2D formats are out of scope.

## 2. Decisions

- Name `echan` for the repo, the CLI, the kyoten plugin, and the main skill; `asmr` for the
  full-control ASMR and reading skill.
- Voice and avatar ship together; voice-only stays possible.
- GitHub only: a local clone or the kyoten plugin; no npx, no marketplace submission.
- Program MIT; the E-chan model is a personal-use release asset (all rights reserved, credit
  ZipZipPipe; see LICENSE), and users can bring their own model.
- Electron for the app: forwarded mouse events make click-through on transparent pixels possible,
  and Chromium is the engine the PSD2Live WebGL player is tested on. Tauri was rejected (no event
  forwarding, a second rendering engine to verify, a Rust toolchain).
- A plain Node daemon between the hooks and the app (§3.1, §3.2).
- `echan install` asks for the scope, global or one project, for every CLI that has both.
- Stock DSH publishes session events to a native Cordis plugin. Custom Claude bridges that include reply text remain supported.
- At most one low-tier model call per reply (§4).

## 3. Architecture

```mermaid
flowchart LR
  subgraph CLIs["agent CLIs"]
    C[Claude Code] & X[Codex] & A[agy] & D[dsh] & K[kyoten dispatcher]
  end
  CLIs -- "hook: event JSON on stdin" --> H["hooks/echan/hook.js<br/>(thin, < 100 ms, fail-open)"]
  H -- "POST /v1/event (socket)" --> DM["echan daemon (Node)<br/>queue · reply shaping · tags<br/>synthesis · take check · cancel"]
  DM -- "HTTP :8199" --> E["speech.cpp engine<br/>(echan voice on)"]
  DM -- "voice only: PCM" --> F[ffplay]
  DM -- "avatar on: PCM + timed lines + cues<br/>(one stream)" --> APP["echan app (Electron)<br/>Live2D · lip sync · bubble · tray"]
  AG[agent via skill] -- "echan cue / params / …" --> APP
```

### 3.1 Why a daemon

Without a long-lived process, every reply needs its own detached speaker, overlapping replies need
generation files and PID files to fence each other (on Windows, PIDs verified through PowerShell
CIM before a kill), and the app needs extra per-sentence processes to line text up with audio. One
long-lived process removes all of that:

- A new reply cancels the current one inside the queue: no PID files, no kill, no generation token.
- Audio, sentence text, and tags leave the daemon in one stream with sample offsets, so the bubble
  and the face are aligned by construction.
- The daemon reuses HTTP connections to Jev and the local model server.

The hook starts the daemon (detached) when it is not running and voice or avatar is enabled; the
daemon exits after 30 min idle. `echan daemon status` shows it.

### 3.2 Why the daemon is plain Node, not Electron

Voice-only users get a Node plus ffplay footprint (about 50 MB), not Electron's (150 MB+). The
Electron app stays a display and audio client with its own control socket. The daemon starts it
(the `electron` binary in `node_modules`) when `avatar` is on, and when the app quits it switches
to the ffplay sink. Rejected alternative: Electron as the only process with a hidden window for
audio; simpler wiring, but voice-only would always carry Electron, and the app's crash would take
voice with it.

### 3.3 Processes and sockets

| Process        | Socket (macOS / Linux; Windows named pipe)               | Clients                             |
| -------------- | -------------------------------------------------------- | ----------------------------------- |
| daemon         | `<data>/daemon.sock` · `\\.\pipe\echan-<user>-<token>-d` | hook, `echan` CLI                   |
| app (optional) | `<data>/control.sock` · `\\.\pipe\echan-<user>-<token>`  | daemon (audio), `echan` CLI, agents |
| engine         | `127.0.0.1:8199` (speech.cpp's own server)               | daemon                              |

`<data>` is the per-user data folder (`~/Library/Application Support/echan`, `%APPDATA%\echan`,
`$XDG_CONFIG_HOME/echan`, or `ECHAN_HOME`). Both sockets share the same hardening (0700 folder,
umask 177, schema-checked JSON, limits; avatar.md §7), and both servers require
`Authorization: Bearer <token>`, checked in constant time. The token is 256 random bits in
`<data>/auth.token` (0600), created by the daemon's first start; the hook and the CLI read it
there. On Windows, where Node cannot put an ACL on a named pipe, `<token>` in the pipe name (its
first 12 hex characters, after a hash of `ECHAN_HOME` when set) also keeps other users from
guessing the name and creating the pipe first.

## 4. Modes

Five independent boolean switches — `avatar`, `voice`, `bubble`, `progress`, and `control` — live
at the top level of `<data>/config.json`, mirrored in the avatar menu (`Voice`, `Speech bubble`,
`Progress notes`) and CLI (`echan voice|bubble|progress|avatar|control on|off`).

- `echan voice on` also starts the engine; `off` stops it. With voice on and the engine down, the
  daemon starts it itself before the reply (at most once a minute after a failure; the bubble
  covers the gap).
- The tray also switches the avatar model (`Model`, `echan model <name>`, reloading the window),
  imports a model folder, viewer HTML, or voice sample picked in the native file dialog (`Import`,
  running the CLI import), opens `<data>/models/` (`Open models folder`, holding `avatars/` and
  `voices/`), and switches the voice model and the voice (`echan voice model|voice <name>`),
  listing only presets already downloaded (`speech models --json`) and voices with a file for the
  current model's codec, so a click never starts a large download.
- `echan avatar on` starts the app; quitting the app from the tray sets `avatar` off, so the
  next reply falls back to ffplay with no setting to change. Launches from the CLI and the
  daemon carry `ECHAN_LAUNCHED=1`: once the control socket is bound, the app re-reads `avatar`
  and quits if it was switched off while Electron was still starting. A direct `pnpm start` has
  no marker and stays open.
- **Full control mode** (`echan control on`): the daemon ignores every hook event — `stop`,
  `post_tool`, `pre_tool`, and `approval` only log `control mode` — so no automatic replies,
  summaries, progress notes, dialogue box, or avatar hook cues run; the hook skips delivery too.
  The agent drives everything itself with `echan say "[tag]line" [--cue <name>|none] [--wait]`
  (`POST /v1/say`). Only a configured leading voice tag repeats on every sentence. Native tags
  stay where written. The runner streams the line to the app without a tagger or summary. At each
  take's audio offset its tagless text goes in the bubble and its tag's cue plays (`--cue`
  overrides it, `none` plays none; `POST /v1/chunk` carries the override). `--wait` holds the
  response until playback ends and reports `spoken`. `say` needs `control` and `voice` on, starts
  a stopped daemon or engine like a reply would, and interrupts a line already playing.
- `echan off` stops both halves at once: it clears `avatar`, `voice`, and `control` in one config
  update, quits the app, stops playback, stops the engine, and stops the daemon. Every step is
  attempted even if an earlier one fails (a held config lock does not skip the quit and stop
  requests), and the command exits non-zero if any failed. Stopping the engine waits up to
  `tts.stopTimeoutMs` (15 s) for its port to stop answering and exits non-zero with a Fix line
  if it still answers. `bubble` and `progress` are left as they are.
- Mute in the tray keeps lip sync and the bubble; it only silences output.
- Long replies use the same [per-harness writer](voice.md#summary-models-by-harness)
  for speech and for one or two bubble lines with voice off. DSH can retry a rejected model
  override on the original model. Each line's voice tag picks its cue through `motions.json` `tags`.

## 5. Events (the hook contract)

The hook stays thin. It sends the daemon an envelope with the CLI's payload trimmed to what the
daemon reads (`raw` slimmed), plus the harness and event the installer put on its command line:

```json
{ "harness": "codex", "event": "stop", "payload": { … } }
```

- kyoten's dispatcher payload (`{event, harness, session, raw}`) passes as is, so the same
  `hook.js` serves both install paths.
- For replies and spoken progress, a detached helper inherits the invoking CLI's environment.
  It binds the event's harness, model route and user settings to a private authenticated socket.
  The daemon receives a writer ID and sends redacted prompts for summaries or tone tags.
  Neither the environment nor executable paths travel with the event. The helper closes its
  socket after playback or cancellation, with an idle timeout if the daemon disappears.
- DSCC events carry a source marker. Only their DeepSeek writer uses the provider overrides.
  A helper that starts playback clears those overrides before serving other events.
- The daemon (`src/daemon/events.js`) maps each CLI's own hook names to `stop`, `post_tool`,
  `pre_tool`, or `approval` (Claude Code and Codex `PermissionRequest`), reads the reply (or the
  transcript), and redacts secrets before any text reaches a model, the engine, or the app. DSH's
  native plugin (`hooks/echan/dsh.js`) sends `approval` itself from DSH's `approval/request` event.
- The `approval` job chooses a fixed line by tool type and harness without using tool input or a
  model. Codex can send `PermissionRequest` before automatic review, so its line describes a check
  without assuming a user prompt. DSH announces its own requests. agy has no approval hook.
  The cancellable job retries the avatar health check for up to five seconds before falling back
  to voice alone. When available, the avatar receives the `approval` cue (`surprised`). If voice
  is off, the engine is starting, or synthesis ends without audio, the enabled dialogue box shows
  the full line. The daemon shares one engine startup and never replays a displayed notice.
- For automatic English and Mandarin speech, the prompt hook sends the daemon a
  `warmup` event with an empty payload. Prompt text and session metadata stay out of it.
  While the avatar is on, the hook also answers the prompt with a
  one-line reminder of the voice and control switches, the `asmr` skill, how to start and end
  a scripted reading, and her cue names, state options and commands. The motion set supplies only
  plain one-word names, each list capped, since a downloaded model's `motions.json` must not be
  able to slip instructions into the agent's context. Installed directly, the hook prints it in
  the CLI's own format (`UserPromptSubmit` context; agy: a turn's first `PreInvocation`); under
  kyoten it answers `{"context": …}` and kyoten's dispatcher formats it.
- The daemon decides everything else (modes, rate limits, the "busy" and "speaking" gates in the
  avatar mixer). In full control mode it ignores these events altogether; the agent speaks and
  poses her itself through `echan say`, `echan cue`, and `echan text`.

## 6. Repository layout

```
echan/
  cli/echan.js            one CLI: install, voice, avatar, daemon, setup, fetch, import, cue, …
  cli/docs.js             pnpm docs:cli: docs/cli.md from the help text
  src/agents/             harness names, transcripts, redaction
  src/voice/              say, speech, spoken, tag, config, engine control, voices/
  src/daemon/             event queue, cancel, sinks (ffplay, app), idle exit
  src/main/ src/preload/ src/renderer/   the Electron app
  src/shared/             protocol, mixer, lipsync, chunks, paths, client, store
  src/tools/              import-viewer, import-model + cubism/ (echan import)
  hooks/echan/            hook.json (kyoten format), hook.js (thin), cli.js (kyoten plugin CLI)
  skills/echan/           SKILL.md (avatar commands; voice needs no skill)
  skills/asmr/            SKILL.md (full-control ASMR and reading script sessions)
  install/                claude, codex, agy, dsh targets and writers (§7.1)
  assets.json             release asset name, version, SHA-256
  motions.json            E-chan's motion set
  test/ e2e/              unit (Vitest, 95 % floor) and Playwright e2e
  .github/workflows/      CI: typecheck, lint, format, unit coverage on Ubuntu and Windows
```

## 7. Install paths

Both paths need the clone (Electron, `node_modules`, the daemon); they differ only in who wires the
hooks.

### 7.1 Local clone

`echan install` writes hook entries that run `node <clone>/hooks/echan/hook.js --harness <h>
--event <e>`, backs up every file it touches, and recognizes its entries by that command, so
`echan uninstall` removes exactly those (and a skill copy only with its `.echan-install` mark). It is idempotent and prints what each CLI still needs (Codex: trust via `/hooks`). Claude Code and Codex
also get the `approval` entry on `PermissionRequest` (Codex after trusting it via `/hooks`). DSH
announces approvals from its native plugin; agy has no approval hook.
The per-CLI files are in the README's Agent CLIs table and `install/targets.js`; the choices
behind them:

- Claude Code project scope writes `.claude/settings.local.json`, not the shared
  `settings.json`, because the clone path is machine-specific.
- Codex reads `hooks.json` from every config layer; project hooks also need the project trusted.
- agy is offered at project scope only (`.agents/hooks.json`, verified live in kyoten) until its
  user-level hook point is verified.
- Standalone global install and uninstall detect an existing DSH home directory. Explicit `--harness dsh --scope global` also allows installation before the first DSH launch and through kyoten. A single launch can use `--patch` instead.
- Skills (`skills/echan` and `skills/asmr`) are copied, not linked, so a moved clone leaves no
  dangling link; re-running `echan install` refreshes them. Each copy's SKILL.md has kyoten's
  `pnpm plugin run echan` examples (and the lead sentence) rewritten to `node "<clone>/cli/echan.js"`
  with forward slashes; the repo copies stay in kyoten form for the kyoten plugin.

### 7.2 kyoten plugin

- kyoten copies only `hooks/echan`, `skills/echan`, and `skills/asmr`. `pnpm plugin run echan setup --clone <dir>`
  adopts or clones the full repo there and runs its setup, which records the clone path in
  `<data>/install.json`; the copied hook and plugin CLI read it there, never from a socket answer.
- `install` refuses to write CLI configs on this path (kyoten already wires them), so no CLI gets
  the hook twice. Run from the clone in a kyoten workspace (a folder with `.kyoten/`), it warns
  that the plugin is the way there (a direct install runs the hooks twice and, at project scope,
  writes this machine's paths into kyoten's tracked hook files) and goes ahead only when the user
  confirms or passes `--yes`.

## 8. Assets

- **E-chan model:** a release asset `echan-model-<version>.tar.gz` (PSD2Live runtime, rig,
  `rig.json`, `web_ui.json`, LICENSE) under the personal-use terms in `LICENSE`. `assets.json` pins
  name, size, and SHA-256; `echan fetch` downloads from the GitHub release and refuses a mismatch.
  It unpacks in Node, not with `tar`: only the model files and LICENSE, refusing links, path
  traversal, and oversized archives.
- **Voices:** the E-chan voice files are Drama-3-Japanese / Irodori-TTS outputs and stay in the
  repo (`src/voice/voices/`).
- **Bring your own:** `echan import <viewer.html | model folder | model3.json>` saves a model into
  `<data>/models/avatars/<name>/` and selects it (Cubism packages are converted to P2LRT at import
  time); `echan voice import <audio>` saves `<data>/models/voices/<name>.voice.gguf`. The tray's
  `Import` menu runs either from a native file dialog; `Model` and `echan model <name>` switch
  models; `echan fetch` installs the built-in model in `<data>/model/`. A model without
  `motions.json` gets a minimal set (idle, one cue per expression).
- **Engine:** the speech.cpp binary, installed by `echan voice install` (running speech.cpp's
  official installer, which checks its SHA-256) or by hand, and its weights (voice.md §2).

## 9. Configuration

- `<data>/config.json` is the single user config file: top-level boolean flags (`avatar`, `voice`,
  `bubble`, `progress`, `control`), the active `model` name (`echan` for the built-in
  `<data>/model/`, else a folder in `<data>/models/avatars/`), plus a `tts` object for
  engine/model/speaker/tagger/progress tuning.
  `<data>/state.json` holds ephemeral desktop window and avatar UI state only (`window`, `scale`,
  `locked`, `clickThrough`, `hooks`, `mute`, `outfit`, `look`).
- Relative voice asset paths inside `tts` (such as `voices/echan.voice.gguf`) resolve against
  `src/voice/`. Existing legacy `src/voice/config.json` files are migrated once into
  `<data>/config.json` and renamed to `config.json.migrated`; `echan setup --voice-config <file>`
  imports directly into `<data>/config.json`. Before the legacy file is renamed, any running
  daemon is asked to exit so the next hook starts the current code.

## 10. Testing

- Unit tests with a 95 % coverage floor across `src/`, `cli/`, `hooks/`, `install/`.
- Daemon: queue, cancel-on-new-reply, idle exit, sink switching (app appears or quits mid-reply),
  engine down, fail-open hook timing (< 100 ms with the daemon down).
- Installers: each writer against fixture config files (add, re-add, uninstall, backup, foreign
  entries untouched).
- e2e: hook → daemon → fake engine → app (lip sync and bubble), and → ffplay sink (a fake player).
- CI (Node 24, Ubuntu and Windows) runs typecheck, lint, format, and the unit tests with coverage.
  e2e needs the E-chan model, which is not in the repository, so it runs locally
  (`ECHAN_E2E_MODEL=<model-dir> pnpm test:e2e`), on macOS and Windows 11.
- Manual: each CLI once, live, on macOS and Windows 11.

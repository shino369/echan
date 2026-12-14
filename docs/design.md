# echan — E-chan voice and avatar for coding agents (design)

Status: approved with decisions in §12, 2026-12-14. Replaces two separate pieces: the kyoten-voice plugin
(kyoten-skills `hooks/kyoten-voice`, about 4,600 lines plus 271 tests) and the echan-desktop app
(branch `feat/desktop-avatar`, not pushed).

## 1. Goal

One GitHub repository, `shino369/echan`, that gives a coding agent a voice and a body:

- **Voice:** the agent's replies (and optional progress notes) spoken with Drama-3-Japanese or
  Irodori-TTS on a local engine, with persona tags, spoken rewrites, and take checking, as
  kyoten-voice does today.
- **Avatar:** E-chan as a transparent, always-on-top Live2D desktop pet, with lip sync, a dialogue
  box, hook reactions, and a cue protocol that small models can drive, as echan-desktop does today.
- **Either or both:** voice and avatar switch on and off independently (§4).
- **Two install paths:** clone the repo and run `echan install` for Claude Code, Codex, Antigravity
  CLI (`agy`), or DeepSeek Harness (`dsh`); or add it as a kyoten plugin (§7).

### Non-goals

- npm publishing, `npx`, or a packaged (signed) `.app` / `.exe`. Users run from a clone.
- A hosted service or any network access beyond the local engine and the agent CLIs the user
  already uses (and GitHub, once, to fetch release assets).
- Other avatars' formats. Bring-your-own means another live2d-from-image export (§8).

## 2. Decisions already made

| Decision                                                              | Source           |
| --------------------------------------------------------------------- | ---------------- |
| Name `echan` (repo, CLI, kyoten plugin, skill)                        | user, 2026-12-14 |
| Ship voice and avatar together; voice-only stays possible             | user             |
| GitHub only; local clone or kyoten plugin; no npx                     | user             |
| E-chan model as a personal-use release asset; BYO model too           | user             |
| Program MIT; model and artwork all rights reserved, credit ZipZipPipe | user, LICENSE    |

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

kyoten-voice starts a detached `say.js` per reply, fences overlapping replies with a generation file
and PID files, and on Windows verifies PIDs through PowerShell CIM before killing. echan-desktop
then added `play-pcm`, `chunk` processes per sentence, and a generation env var to line them up.
All of that exists because nothing lives longer than one reply. One long-lived process removes it:

- A new reply cancels the current one inside the queue: no PID files, no kill, no generation token.
- Audio, sentence text, and tags leave the daemon in one stream with sample offsets, so the bubble
  and the face are aligned by construction; `onChunk`, `play-pcm`, and `echan chunk` go away.
- Tagger, Jev, and writer warm state (HTTP keep-alive, local llama-server handles) is reused.

The hook starts the daemon (detached) when it is not running and voice or avatar is enabled; the
daemon exits after 30 min idle. `echan status` shows both processes.

### 3.2 Why the daemon is plain Node, not Electron

Voice-only users get the kyoten-voice footprint (Node plus ffplay, about 50 MB), not Electron's
(150 MB+). The Electron app stays what echan-desktop is: a display and audio client with its own
control socket. Rejected alternative: Electron as the only process with a hidden window for audio;
simpler wiring, but voice-only would always carry Electron, and the app's crash would take voice
with it.

### 3.3 Processes and sockets

| Process        | Socket (macOS / Linux; Windows named pipe)       | Clients                             |
| -------------- | ------------------------------------------------ | ----------------------------------- |
| daemon         | `<data>/daemon.sock` · `\\.\pipe\echan-<user>-d` | hook, `echan` CLI                   |
| app (optional) | `<data>/control.sock` · `\\.\pipe\echan-<user>`  | daemon (audio), `echan` CLI, agents |
| engine         | `127.0.0.1:8199` (speech.cpp's own server)       | daemon                              |

`<data>` is the per-user data folder (`~/Library/Application Support/echan`, `%APPDATA%\echan`,
`$XDG_CONFIG_HOME/echan`). Both sockets keep the hardening from the echan-desktop audit (0700
folder, umask 177, schema-checked JSON, limits).

## 4. Modes

Two switches in `config.json`, also in the tray and the CLI (`echan voice on|off`,
`echan avatar on|off`):

| voice | avatar | On a reply                                                                                           | On tool events       |
| ----- | ------ | ---------------------------------------------------------------------------------------------------- | -------------------- |
| on    | on     | spoken through the app: lip sync, timed bubble, tag cues                                             | focus / worried cues |
| on    | off    | spoken through ffplay (today's kyoten-voice)                                                         | nothing              |
| off   | on     | the shaped reply's first sentence(s) in the bubble, a cue picked by the tag rules (no engine needed) | focus / worried cues |
| off   | off    | nothing; the hook exits at once                                                                      | nothing              |

- `echan voice on` also starts the engine (today's `voice.js on`); `off` stops it. With voice
  on and the engine down, the daemon runs `voice.js on` itself before the reply (at most once a
  minute after a failure; the bubble covers the gap).
- The tray also switches the voice model and the voice (`echan voice model|voice <name>`),
  listing only presets already downloaded (`speech models --json`) and voices with a file for
  the current model's codec, so a click never starts a large download.
- `echan avatar on` starts the app; quitting the app from the tray sets `avatar` off, so the
  next reply falls back to ffplay with no setting to change.
- Mute in the tray keeps lip sync and the bubble; it only silences output.

## 5. Events (the hook contract)

The hook normalizes every CLI's payload (ported from kyoten `utils/harness/input.js`,
`language_guard.js` transcript reading, and kyoten-voice's agy transcript reader) into:

```json
{ "event": "stop", "harness": "codex", "session": "…", "reply": "…" }
{ "event": "progress", "harness": "claude", "session": "…", "text": "…" }
{ "event": "tool", "phase": "pre", "kind": "shell", "failed": false }
```

- Text is redacted (`redact.js` port) before it leaves the hook.
- kyoten's dispatcher payload (`{event, harness, tool, raw}`) is accepted as is, so the same
  `hook.js` serves both install paths.
- The daemon decides everything else (modes, rate limits, the "busy" and "speaking" gates already
  in the avatar mixer).

## 6. Repository layout

```
echan/
  cli/echan.js            one CLI: install, voice, avatar, status, setup, fetch, import, cue, …
  src/agents/             hook input normalization, transcripts, redact (ported from kyoten)
  src/voice/              say, speech, spoken, tag, config, engine control, voices/ (ported kyoten-voice)
  src/daemon/             event queue, cancel, sinks (ffplay, app), idle exit
  src/main/ src/preload/ src/renderer/   the Electron app (echan-desktop, kept in place)
  src/shared/             protocol, mixer, lipsync, chunks, paths, client, store
  hooks/echan/            hook.json (kyoten format) + hook.js (thin)
  skills/echan/           SKILL.md (avatar commands; voice needs no skill)
  install/                claude, codex, agy, dsh writers (§7.1)
  assets.json             release asset names, versions, SHA-256
  motions.json            E-chan's motion set
  test/ e2e/              unit (Vitest, 95 % floor) and Playwright e2e
```

## 7. Install paths

Both paths need the clone (Electron, `node_modules`, the daemon); they differ only in who wires the
hooks.

### 7.1 Local clone

```bash
git clone https://github.com/shino369/echan && cd echan
pnpm install
node cli/echan.js setup            # engine + weights (checksummed), E-chan assets, config
node cli/echan.js install          # detects CLIs; --harness claude,codex,agy,dsh to choose
```

- `install` writes **user-level** hook entries that run `node <clone>/hooks/echan/hook.js
--harness <h>`, with a backup of every file it touches and an `echan` marker so `echan uninstall`
  removes exactly its own entries. It is idempotent and prints what each CLI still needs (Codex:
  trust via `/hooks`).
- The skill is linked into each CLI's user skill folder where one exists.
- Per-CLI targets, checked in P0 (2026-12-14: Claude Code 2.1.346, Codex 0.173.0 source and
  `~/.codex`, agy from kyoten's live tests; agy is not installed on this Mac):

  | CLI         | Global (user) scope                                                                                      | Project scope                                                                                                                          |
  | ----------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
  | Claude Code | `~/.claude/settings.json` hooks; `~/.claude/skills/echan`                                                | `<project>/.claude/settings.local.json` (the clone path is machine-specific, so not the shared file); `<project>/.claude/skills/echan` |
  | Codex       | `$CODEX_HOME/hooks.json` (`~/.codex`, every config layer reads `hooks.json`); `~/.codex/skills/echan`    | `<project>/.codex/hooks.json` (needs project trust); `<project>/.agents/skills/echan`; both need `/hooks` once                         |
  | agy         | hooks: unverified (to check on the Windows machine); skills: `~/.gemini/antigravity/global_skills/echan` | `<project>/.agents/hooks.json` (named groups, commands run from `.agents/`), verified live in kyoten                                   |
  | dsh         | through the Claude Code entries and the user's own bridge setup                                          | same                                                                                                                                   |

  Until agy's global hook point is verified, `echan install --harness agy` offers project scope
  only and says why.

- Skills are copied (not linked) so a moved clone leaves no dangling link; `echan install` re-run
  refreshes them.

### 7.2 kyoten plugin

```bash
pnpm plugin add --url shino369/echan --hook echan --skill echan
pnpm plugin run echan setup        # clones (or adopts) the full repo, pnpm install, assets
```

- kyoten copies only `hooks/echan` and `skills/echan`. `setup` records the clone path in
  `<data>/install.json`; the copied hook reads it there, never from a socket answer (closes audit
  finding H1 by construction).
- `install` refuses to write CLI configs on this path (kyoten already wires them), so no CLI gets
  the hook twice.

## 8. Assets

- **E-chan model:** a release asset `echan-model-<version>.zip` (PSD2Live runtime, rig, `rig.json`)
  under the personal-use terms in `LICENSE`. `assets.json` pins name and SHA-256; `echan fetch`
  downloads from the GitHub release and refuses a mismatch.
- **Voices:** the E-chan voice files (`echan*.voice.gguf`, 350 KB) move to the same release asset
  terms (they are her voice). Open question 2.
- **Bring your own:** `echan import <viewer.html>` (exists) for a model; `echan voice import
<audio>` (today's `voice.js import`) for a voice. A model without `motions.json` gets a
  generated minimal one (idle, expressions as cues).
- **Engine:** speech.cpp binary and weights through today's `voice.js` setup flow, checksummed.

## 9. Configuration and migration

- `<data>/config.json` holds the two switches (`voice`, `avatar`) and avatar settings. Voice tuning
  stays in `src/voice/config.json` (git-ignored, today's kyoten-voice keys) so `voice.js` and its
  relative voice paths work unchanged (P2 decision).
- `echan setup` imports an existing kyoten-voice `config.json` and voice files when it finds them.
- kyoten-voice in kyoten-skills is frozen at its current release until echan reaches parity, then
  gets a README pointer to echan. The `feat/voice-on-chunk` branch is dropped, not merged.
- echan-desktop: the local repo is renamed `echan` and continues its history; kyoten-voice's code
  is copied in with its source commit recorded (no history import).

## 10. Testing

- Port kyoten-voice's 271 tests with the code; keep the 95 % coverage floor across `src/`, `cli/`,
  `hooks/`, `install/`.
- Daemon: queue, cancel-on-new-reply, idle exit, sink switching (app appears or quits mid-reply),
  engine down, fail-open hook timing (< 100 ms with the daemon down).
- Installers: each writer against fixture config files (add, re-add, uninstall, backup, foreign
  entries untouched).
- e2e: hook → daemon → fake engine → app (lip sync and bubble), and → ffplay sink (a fake player).
- Manual: macOS here; Windows 11 via agy on the other machine; each CLI once, live.

## 11. Phases

| Phase | Work                                                                         | Done when                                            |
| ----- | ---------------------------------------------------------------------------- | ---------------------------------------------------- |
| P0    | Spikes: user-level hook and skill points for Claude Code, Codex, agy, dsh    | a verified table replaces §7.1's "to verify"         |
| P1    | Rename repo, new layout, port kyoten-voice into `src/voice` and `src/agents` | ported tests pass unchanged in meaning               |
| P2    | Daemon, thin hook, ffplay sink, `echan voice on/off`                         | voice-only parity with kyoten-voice through kyoten   |
| P3    | App sink (one stream), voice-off avatar mode, tray and CLI switches          | all four modes in §4 work                            |
| P4    | `echan install/uninstall` per CLI, `echan setup`, kyoten plugin path         | fresh clone → speaking in each CLI with two commands |
| P5    | Release asset packaging, `echan fetch`, README, Windows check                | a clean machine follows the README end to end        |

Each phase ends with `pnpm check` green; review and security audit before the first push.

## 12. Decisions on the open questions (user, 2026-12-14)

1. **Daemon in plain Node.** It starts the Electron app (the `electron` binary in `node_modules`) as
   a child when `avatar` is on and streams audio, timed lines, and cues to the app's control socket;
   when the app quits it switches to the ffplay sink at the next sentence.
2. **Voices** are lower priority than the avatar. They are Drama-3-Japanese / Irodori outputs, so
   they may stay in the repo. Users pick and import their voice file from the CLI
   (`echan voice set <name|file>`, `echan voice import <audio>`).
3. **dsh** uses the Claude Code hook adapter (as kyoten-voice does); dsh users set up the bridge
   themselves. `echan install` prints the bridge note, nothing more.
4. **Claude Code:** no marketplace submission. `echan install` sets it up locally from the clone and
   asks for the scope: global (user settings) or one project (that project's settings). The same
   scope question applies to every CLI that has both levels.
5. **One low-tier model call per reply, its job set by the switches.** The writer (today's
   `spoken.writer`: Haiku, Luna, Hydrogen, or a local model) gets one prompt built from the modes:

   | voice | avatar | The writer returns                                     |
   | ----- | ------ | ------------------------------------------------------ |
   | on    | on     | spoken lines with voice tags, plus a cue name per line |
   | on    | off    | spoken lines with voice tags (today's spoken rewrite)  |
   | off   | on     | one or two short bubble lines and a cue name each      |
   | off   | off    | no call                                                |

   Cue names come from the motion set (`echan cues`), validated like every protocol command; a bad
   answer falls back to the tag rules. Short replies skip the call as today (Jev / rules path).

## 13. Risks

- Per-CLI hook formats change often (Codex and agy especially); P0 pins versions and the installers
  check them.
- A daemon is a new failure mode: the hook must stay fail-open and never block the CLI.
- Porting kyoten-voice's edge-case fixes (take checking, ASR retries, tagger fallback) by copy, not
  rewrite; behavior changes only where §3.1 removes process fencing.
- macOS Gatekeeper and Windows SmartScreen do not apply to a clone run with `pnpm`, but users must
  install Node 24 and pnpm themselves.

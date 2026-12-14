# Design: E-chan desktop avatar (`echan-desktop`)

Status: approved 2026-12-14, with a speech dialogue box added (§4.5). Decisions in §12.

## 1. Goal

A small desktop program that shows the E-chan v2.2 Live2D avatar on the screen: frameless,
transparent background, always on top, like a desktop pet. Agents control her during a session:

- **Cue level (any model, including Haiku):** one word from a predefined motion set, such as
  `{"cue":"teasing"}`. Closed vocabulary, validated, impossible to misuse.
- **Direct level (Opus or Fable, or a human):** set any of the rig's 77 parameters, play keyframed
  timelines, switch behaviors, define new cues at runtime, and take a snapshot to check the pose.
- **Voice:** kyoten-voice's synthesized speech plays through the avatar with vowel lip sync, and
  its per-sentence style tags (`[からかうように]` …) pick matching cues.
- **Dialogue box:** the sentence being spoken appears in a speech bubble beside her, in step with
  the audio; it can be switched on and off.
- **Hook:** a kyoten hook plugin (like kyoten-voice) reacts to `pre_tool`, `post_tool`, and `stop`
  in every harness (Claude Code, Codex, DSH, agy), failing open when the app is not running.

### Non-goals (for now)

- Packaging, installers, auto-update, code signing. `pnpm start` from a checkout is enough.
- Speech synthesis inside the app. kyoten-voice stays the only TTS engine.
- Speech recognition or camera tracking (the v2.2 viewer has camera tracking; not ported).
- Other avatars. The model loader is generic, but only E-chan's motion set ships.

## 2. What exists (inventory, 2026-12-14)

`resources/echan/Echan_v2.2/` holds a PSD2Live export. `Echan.html` (68 MB) inlines everything the
avatar needs, and none of it is Live2D's proprietary Cubism SDK:

| Piece                   | Source                               | Size   | License |
| ----------------------- | ------------------------------------ | ------ | ------- |
| `P2LPlayer` (WebGL 1)   | PSD2Live web player, inline in HTML  | ~900 l | MIT     |
| `p2l_runtime.wasm`      | PSD2Live runtime, base64 in HTML     | 633 KB | MIT     |
| `echan.p2lrt` (rig)     | base64 in HTML; textures inside      | 35 MB  | user's  |
| viewer controller logic | `live2d_pipeline.py` viewer template | ~600 l | user's  |

`tasks/echan-desktop-pet-261214/scripts/inventory-rig.mjs` loads the rig in the runtime under Node.
Its output, `tmp/rig-inventory.json`:

- Canvas 1530 × 2720; 81 meshes; hit areas `HitAreaHead`, `HitAreaBody`; no pose groups.
- Clips (`player.play(id)`): `modifier:m29…` = Idle (12 s loop), m30 Blink, m31 Nod (1.58 s),
  m32 Shake (1.67 s), m33 Talk (6.04 s babble). The id suffix is hex of `motion`; the model3.json
  motion groups give the names.
- Expressions (`player.expression(id)`, 0.5 s fades): `smile sad angry surprised shy sleepy
flustered teasing smug`, plus prop expressions `exp_moe_sleeve exp_tongue_toggle exp_droop_ears
outfit_kareshirt outfit_pop exp_paws` (the viewer drives props by parameter instead).
- 77 parameters, e.g. `ParamAngleX ±30`, `ParamAngleY ±20`, `ParamAngleZ ±15`, `ParamBodyAngleX/Y/Z
±10`, `ParamBodyLean ±10`, `ParamKnee 0..1`, `ParamEyeL/ROpen 0..2 (1)`, `ParamEyeBallX/Y`,
  `ParamA/I/U/E/O`, `ParamMouthOpenY`, `ParamOutfit 0..2`, `ParamArmPose`, `ParamPaws`,
  `ParamTongue`, `ParamEarDroop`, `ParamBlush (0.76)`, hair and accessory swing parameters.
- Player API: `create`, `play`, `expression`, `lookAt(x, y)`, `lipSync(level)`,
  `setParameter`, `parameterRanges`, `parameterValues`, `behaviors(flags)` (1 blink, 2 breath,
  4 gaze, 8 lip sync), `hitTest(clientX, clientY)`, `wind`, `resetSimulation`, `dispose`. The
  canvas is created with `alpha: true, premultipliedAlpha: true` and cleared to `(0,0,0,0)`, so a
  transparent window shows only the avatar.
- The viewer wraps `player.update` and rewrites parameters every frame: held sliders, body follow
  (`BODY_SHARE` X 0.28 / Y 0.3 / Z 0.33, 0.18 s lag), knee from pitch, breath, toggles
  (`WEB_UI.toggles`: outfit kare-shirt/pop exclusive, hands up, paws requires hands up, tongue,
  droop ears), and microphone vowel lip sync (LPC formants → `ParamA…O`, `VOWEL_OPEN` jaw levels).

kyoten-voice (`~/Documents/GitHub/personal/kyoten-skills/hooks/kyoten-voice`):

- `say.js` streams 16-bit mono PCM (44.1 kHz Drama, 48 kHz Irodori) into one player process per
  reply; the player command is configurable: `config.player` argv with `{rate}` substituted
  (`playerArgs`). A newer reply kills the old player (generation fencing).
- Style tags per sentence: `[甘えるように]` (default), `[優しく]`, `[からかうように]`,
  `[呆れたように]`, `[囁き]`, `[心配そうに]`, `[得意げに]`. The tag is known per chunk inside
  `say.js` but not passed to the player.

kyoten plugin hooks: events `pre_tool`, `post_tool`, `stop`; 5 s timeout; output never reaches the
model. So teaching an agent the protocol needs a skill, not a hook.

## 3. Architecture

```mermaid
flowchart LR
  subgraph Agents
    A1["Opus / Fable (direct)"]
    A2["Haiku or rules (cues)"]
  end
  subgraph kyoten
    H["echan-avatar hook plugin<br/>pre_tool / post_tool / stop"]
    V["kyoten-voice say.js"]
  end
  CLI["echan CLI (Node)"]
  subgraph App["echan-desktop (Electron)"]
    M["main: control server,<br/>window, tray, cursor"]
    R["renderer: P2LPlayer + controller<br/>(layer mixer, lip sync, audio)"]
  end
  A1 -- "echan … / skill" --> CLI
  A2 -- "echan cue …" --> CLI
  H --> CLI
  V -- "player = echan play-pcm --rate {rate}<br/>+ tag events" --> CLI
  CLI -- "HTTP over Unix socket / named pipe" --> M
  M -- "IPC (contextBridge)" --> R
```

One long-running Electron app owns the window and the avatar. Everything else talks to it through
the `echan` CLI, a short-lived Node script, so hooks, kyoten-voice, and agents (via the Bash tool)
use one path. The CLI never blocks a hook: if the app is not running it exits 0 within ~50 ms
(`play-pcm` falls back to ffplay instead, §6).

### 3.1 Why Electron

| Need                                  | Electron                                        | Tauri v2                                                |
| ------------------------------------- | ----------------------------------------------- | ------------------------------------------------------- |
| Transparent, frameless, on top        | yes (macOS, Windows)                            | yes; macOS transparency needs `macOSPrivateApi`         |
| Click through transparent pixels      | `setIgnoreMouseEvents(true, { forward: true })` | ignore-cursor only, no forwarding: poll the cursor      |
| WebGL 1 + WASM of the existing player | Chromium, same engine the viewer is tested on   | WKWebView / WebView2: second rendering engine to verify |
| Language                              | Node ESM, like kyoten                           | Rust toolchain                                          |

Electron costs ~100 MB on disk and ~150 MB RAM. For a personal pet that is acceptable; the
forwarded mouse events and one rendering engine decide it. Both are open source.

## 4. The app (`echan-desktop`)

### 4.1 Main process

- Window: `transparent: true, frame: false, hasShadow: false, resizable: false, alwaysOnTop: true`
  at level `floating`, `skipTaskbar`, `visibleOnAllWorkspaces`. Default 360 × 640 logical px
  (the canvas aspect is 9 : 16), bottom-right of the primary display. Scale 50–200 % in 10 % steps.
- Click-through: the window ignores the mouse (`setIgnoreMouseEvents(true, { forward: true })`);
  the renderer hit-tests each forwarded move against the avatar (`player.hitTest`, plus an alpha
  readback fallback) and asks main to stop ignoring while the cursor is over her. Clicks on empty
  pixels reach the app below.
- Interaction: drag on the body moves the window; wheel over her scales; click the head = `pat`
  cue; double click = `surprised`; right click opens the menu.
- Tray / menu bar icon: show/hide, outfit, scale, "lock position", "click-through always", mute,
  open log folder, quit.
- Gaze: polls `screen.getCursorScreenPoint()` at 30 Hz and sends the cursor relative to her head,
  so her eyes and head follow the mouse anywhere on the screen (when gaze mode is `cursor`).
- Persistence: position, scale, outfit, and mute in `app.getPath('userData')/state.json`.
- Single instance (`requestSingleInstanceLock`); a second launch shows the first.
- Control server: §5.1.

### 4.2 Renderer

- Loads `p2l.js`, `p2l_runtime.wasm`, and `echan.p2lrt` from the model folder (§4.4) over a custom
  `echan-model://` protocol; no network, `contextIsolation: true`, `sandbox: true`,
  `nodeIntegration: false`, CSP `default-src 'self' echan-model:`.
- `Controller` wraps `player.update` (the viewer's pattern) and runs the layer mixer (§7) once per
  frame before the runtime update.
- Ports from the v2.2 viewer: body follow, knee from pitch, breath, toggle rules (exclusive groups,
  `requires`), vowel lip sync. Ported as plain modules with unit tests, not copied as a blob.
- Pauses rendering when hidden; caps at 60 fps; drops to 30 fps when idle for 30 s.

### 4.3 Audio and lip sync

- `play-pcm` streams raw s16le mono into the app (§6). The renderer schedules each chunk as an
  `AudioBufferSourceNode` back to back after a 100 ms lead (a `StreamClock` keeps where every
  sample plays), and the analyser reads the 2048 samples ending at the one heard now. This replaces
  the planned `AudioWorklet` ring buffer: same latency, no worklet module under the CSP.
- The `/v1/audio` request returns once the last sample was heard, so the player process lives as
  long as the speech, like ffplay does.
- Lip sync: RMS → `lipSync(level)`; LPC formants → `ParamA/I/U/E/O` weights (the viewer's
  `BASE_FORMANTS` and `VOWEL_OPEN`). Analysis runs on the played samples, so the mouth matches what
  the user hears.
- End of stream or a closed connection flushes the buffer and closes the mouth within 150 ms. A
  new stream replaces the old one (kyoten-voice already kills the old player).
- Mute in the tray: lip sync still runs, output gain 0.

### 4.4 Model folder

The app needs a folder with:

```text
p2l.js  p2l_runtime.wasm  echan.p2lrt  motions.json  web_ui.json
```

`echan import <Echan.html> <dir>` extracts the first three and `WEB_UI` from a single-file viewer
(what `scripts/inventory-rig.mjs` already does by hand), checks the wasm and `P2LRT` magic bytes,
and writes `rig.json` (the inventory). A live2d-from-image web folder can be copied as is. The
folder path comes from `--model <dir>` or `state.json`; the default is the model folder under the
app's user-data directory. The rig is the user's artwork and is never committed to a public repo.

### 4.5 Dialogue box

- A speech bubble above-left of her head (it flips to the right near the screen edge) shows the
  sentence being spoken: the chunk text kyoten-voice synthesized, in Japanese as spoken, not the
  raw reply with code and paths.
- Timing: each chunk event carries the sample offset where its audio starts in the stream (§6). The
  renderer shows the text when the played position reaches that offset, types it out over the
  chunk's length, and hides the bubble 1.5 s after the stream ends.
- `{"text":"…","for":4}` (CLI `echan text "…"`) shows a line without audio, for agents that want a
  bubble but no voice; ≤ 200 characters, plain text (rendered with `textContent`, never HTML).
- On/off: tray item "Dialogue box", CLI `echan ui bubble=on|off`, `{"op":"ui","bubble":false}`;
  persisted in `state.json`; default on. Off hides the bubble only; voice and lip sync go on.
- The window is taller than the avatar to leave room for the bubble; the bubble area is
  click-through like the empty pixels.

## 5. Control protocol

### 5.1 Transport

- HTTP/1.1 over a Unix domain socket (`$XDG_RUNTIME_DIR` or the user-data dir, mode 0600) on macOS,
  and a per-user named pipe `\\.\pipe\echan-<user>` on Windows. Browsers cannot reach either, which
  removes CSRF and DNS rebinding without tokens.
- JSON requests, at most 64 KB; audio up to 30 min of PCM per stream.
- `curl --unix-socket` works on macOS for debugging; the `echan` CLI is the supported client.

### 5.2 Envelope

`POST /v1/command` with one command or `{"batch":[…]}` (≤ 32). Every response is
`{"ok":true,…}` or `{"ok":false,"error":"…","fix":"…"}`; unknown keys are errors and the `fix`
lists the valid values, so a small model can correct itself in one retry.

### 5.3 Cue level (the predefined motion set)

```json
{ "cue": "teasing" }
{ "cue": "nod", "for": 2 }
{ "cues": ["surprised", "smug"] }
{ "state": { "outfit": "pop", "arms": "up", "ears": "droop" } }
{ "look": "cursor" }
```

- `cue`: a name from `motions.json`. `for` seconds (0.3–30) overrides the cue's own duration.
- `cues`: up to 4 played in order.
- `state`: persistent props, each a closed enum (§5.5); the toggle rules apply (`paws` needs
  `arms: up`; outfits are exclusive).
- `look`: `cursor | user | screen | left | right | up | down | away`.

CLI forms: `echan cue teasing`, `echan cue nod --for 2`, `echan state outfit=pop`, `echan look
cursor`, `echan cues` (lists names with one-line descriptions, for prompts).

### 5.4 Direct level (full control)

```json
{ "op": "params", "values": { "ParamAngleX": 12, "ParamEyeLOpen": 0.3 }, "fade": 0.25, "hold": 2 }
{ "op": "timeline", "duration": 2.4, "loop": false,
  "tracks": { "ParamAngleX": [[0, 0], [0.6, 15, "easeOut"], [2.4, 0, "easeInOut"]] } }
{ "op": "release", "params": "all", "fade": 0.3 }
{ "op": "expression", "id": "smug" }
{ "op": "clip", "id": "Nod" }
{ "op": "behaviors", "blink": true, "breath": true, "idle": false, "gaze": "off" }
{ "op": "define", "cue": "wink", "spec": { … }, "save": true }
```

- `params`: values are clamped to the rig's ranges (and reported back when clamped); `hold` null
  keeps them until `release`.
- `timeline`: keyframes `[t, value, easing?]`, easing `linear | easeIn | easeOut | easeInOut |
step`; ≤ 80 tracks, ≤ 256 keys each, ≤ 60 s.
- `expression` / `clip`: raw runtime ids or model3 names (`Idle`, `Blink`, `Nod`, `Shake`, `Talk`).
- `define`: adds a cue in the same format as `motions.json`; with `save` it is written to
  `motions.user.json`, so a cue designed by a strong model becomes one word for Haiku.

Queries (`GET`):

- `/v1/rig`: parameters with ranges and defaults, clips, expressions, hit areas, cue names.
- `/v1/state`: current parameter values, active cue, expression, held parameters, behaviors,
  speaking, window position and scale.
- `/v1/snapshot?scale=0.5`: a PNG of the avatar (transparent), so an agent can see the pose it
  set. The CLI writes it to a file path (`echan snapshot out.png`).

### 5.5 `motions.json` (the motion set)

One file defines everything the cue level can do:

```json
{
  "schema": 1,
  "cues": {
    "teasing": {
      "description": "playful teasing, pointing out a mistake",
      "expression": "teasing",
      "clip": null,
      "params": { "ParamAngleZ": 6, "ParamEarTilt": 0.3 },
      "look": "user",
      "duration": 3.0
    },
    "proud": {
      "description": "boasting about her own result",
      "expression": "smug",
      "clip": "Nod",
      "duration": 2.5
    },
    "think": {
      "description": "thinking, looking up",
      "params": {
        "ParamAngleY": 8,
        "ParamEyeBallX": -0.4,
        "ParamEyeBallY": 0.6,
        "ParamBrowLY": 0.3
      },
      "look": "away",
      "duration": 4
    }
  },
  "states": {
    "outfit": {
      "default": { "ParamOutfit": 0 },
      "kareshirt": { "ParamOutfit": 1 },
      "pop": { "ParamOutfit": 2 }
    },
    "arms": { "down": { "ParamArmPose": 0 }, "up": { "ParamArmPose": 1 } },
    "paws": { "off": { "ParamPaws": 0 }, "on": { "ParamPaws": 1 }, "requires": { "arms": "up" } },
    "tongue": { "in": { "ParamTongue": 0 }, "out": { "ParamTongue": 1 } },
    "ears": { "normal": { "ParamEarDroop": 0 }, "droop": { "ParamEarDroop": 1 } }
  },
  "tags": {
    "[甘えるように]": "smile",
    "[優しく]": "gentle",
    "[からかうように]": "teasing",
    "[呆れたように]": "sigh",
    "[囁き]": "whisper",
    "[心配そうに]": "worried",
    "[得意げに]": "proud"
  },
  "hooks": { "pre_tool": "focus", "post_tool_error": "worried", "stop": "idle" }
}
```

Initial cue set (≈ 20): `idle neutral smile gentle sad angry surprised shy sleepy flustered
teasing smug proud sigh whisper worried think focus nod shake pat blep yawn`. Each is an
expression, an optional clip, an optional parameter overlay with its own fade, an optional gaze
mode, and a duration after which she returns to `idle`. Cues never change `states`.

## 6. kyoten-voice integration

1. **Audio, no kyoten-voice change:** set kyoten-voice `config.player` to
   `["node", "<echan-desktop>/cli/echan.js", "play-pcm", "--rate", "{rate}"]`. `play-pcm` streams stdin to
   the app. When the app is not running it `exec`s ffplay with kyoten-voice's default arguments, so
   speech never goes silent. A killed `play-pcm` closes the stream and the app stops at once.
2. **Chunk events, small kyoten-voice change (P3, separate PR to kyoten-skills):** an optional
   `config.onChunk` argv that `say.js` runs (fire and forget, no shell) each time it writes a
   chunk to the player, with one JSON line on stdin:
   `{"generation":"…","offset":123456,"rate":44100,"tag":"[からかうように]","text":"…"}`.
   `offset` is the chunk's first sample in the player stream, counted by `lazyPlayer` (lead
   silence included), so the app can align the bubble and the cue with what is heard. The player
   process gets the same generation in `KYOTEN_VOICE_GENERATION`, which `play-pcm` passes to
   `/v1/audio`; a chunk that arrives before its stream connects waits for it. Example:
   `["node", "<echan-desktop>/cli/echan.js", "chunk"]`. `echan chunk` forwards it; the app maps `tag`
   through `motions.json` `tags` and shows `text` in the dialogue box. Without the PR, the hook's
   `stop` reaction applies and there is no bubble for voice.

## 7. Parameter arbitration

Per frame, the controller writes parameters before `player.update(dt)`. Layers from low to high;
a higher layer owns a parameter it writes, so lower layers skip it:

| #   | Layer      | Writes                                                             |
| --- | ---------- | ------------------------------------------------------------------ |
| 0   | runtime    | rig defaults, Idle clip, blink, breath, gaze (`behaviors`)         |
| 1   | states     | outfit, arms, paws, tongue, ears (persistent)                      |
| 2   | cue        | expression (runtime fade), gesture clip, overlay params (own fade) |
| 3   | procedural | cursor gaze → `lookAt`, body follow, knee                          |
| 4   | speech     | `ParamMouthOpenY`, `ParamA…O`, `lipSync` while audio plays         |
| 5   | direct     | `params` / `timeline` from the direct level, until released        |

Measured in the P0 spike (2026-12-14, `tasks/echan-desktop-app/scripts/spike-*.mjs` in kyoten):

- `setParameter` writes the base value. The Idle clip, expressions, blink, and gaze all apply on
  top of it, so a direct write of `ParamAngleX = 25` reads back 12.8 during Idle. Base writes also
  persist after the writer stops. Only persistent states (layer 1) use `setParameter`.
- The runtime has `p2l_set_parameter_override(rig, index, value, weight)` and
  `p2l_clear_parameter_overrides(rig)`. An override with weight 1 wins over the Idle clip, an
  expression, and blink (`ParamEyeLOpen = 1.5` held exactly for 4 s with blinks running); weight
  0.5 mixes half (`-0.9` over `0` reads `-0.45`); clearing returns to normal blinking at once.
- Gaze (`lookAt`, behavior 4) is added after overrides: with `lookAt(1, 1)` an override of
  `ParamAngleX = 25` read 53.9.

So the cue overlay (layer 2), speech (layer 4), and the direct level (layer 5) write overrides,
with the weight as their fade; the controller merges the layers into one override per parameter
each frame (highest layer wins, its weight fading over the lower value). While a direct value holds
a gaze parameter (`ParamAngleX/Y/Z`, `ParamEyeBallX/Y`, `ParamBodyAngle*`), the controller centres
`lookAt` and turns gaze off, and turns it back on after release.

## 8. Hook plugin `echan-avatar` and the skill

- `hooks/echan-avatar/hook.json` (schema 1, harnesses `claude codex dsh agy`): `pre_tool`,
  `post_tool`, and `stop` run `hook.js`, which sends `{"hook":"<event>"}` (`post_tool_error` when
  the tool response reports a failure) and exits; silent, fail-open, 400 ms timeout. The app maps
  the event through `motions.json` `hooks` and gates it: hooks switch off, speaking (voice tags
  lead), at most one cue per 2 s (`stop` excepted), `pre_tool` only from idle, and a repeat of the
  playing cue extends it. `hook.js` imports nothing from the repository because kyoten copies the
  folder; a unit test keeps its socket rule equal to `src/shared/paths.js`.
- `stop` returns her to `idle`. Picking a cue from the final reply (keyword rules or a cheap model)
  is left for later: with kyoten-voice on, tags already drive her face.
- Skill `skills/echan-avatar` (added with `pnpm plugin add --dir <echan-desktop> --hook
echan-avatar --skill echan-avatar`): the commands, the cue list, the direct ops, ranges of the
  main parameters, and "take a snapshot to check". Agents run `pnpm plugin run echan-avatar
<command>`; the hook's `cli.js` asks the running app for its CLI path (`/v1/health` `cli`) and
  forwards, so no path to the checkout is needed. The persona already says she is E-chan; the
  skill adds no per-turn tokens.

## 9. Security

- Local only: socket 0600 / per-user pipe; no TCP port; renderer sandboxed with no network.
- Every command is schema-checked with unknown keys rejected; numeric values clamped to rig
  ranges; size, count, and duration limits as above; no `eval`, no file paths in commands except
  the CLI's own `snapshot` output path (written by the CLI, not the app).
- `define … save` writes only `motions.user.json` in the user-data dir.
- The CLI passes argv to `spawn` without a shell (ffplay fallback).
- No network: every host name maps to nothing, only `echan:` (and `data:`/`blob:`) requests load,
  WebRTC may not use direct UDP, and every permission check is refused.
- The socket folder is 0700 and the socket is created under umask 177. The preload's listeners
  return nothing, so no part of `ipcRenderer` reaches the page.
- Asset URLs are decoded per segment; an encoded `/`, `\`, NUL, `.` or `..` segment is refused.
  Names from the motion set are looked up as own keys only (`constructor` is not a cue).
- The plugin CLI runs a CLI path from `/v1/health` only when it is an absolute `cli/echan.js`
  owned by the user and not group- or world-writable.
- Trust: the imported model's `p2l.js` is code and runs in the renderer; import only your own
  exports. On Windows a named pipe can be created first by another local user (the app then exits
  with an error; a client could reach the impostor). Accepted for a single-user desktop.
- Not limited (same-user clients only): audio and snapshot request rates, the number of saved
  cues.

## 10. Repository and tests

- New repo `~/Documents/GitHub/personal/echan-desktop` (pnpm, Node ESM, Electron, Vitest), with
  `app/` (main, preload, renderer), `cli.js`, `hook/` (kyoten hook plugin), `skill/`,
  `motions.json`, and no model files.
- Unit tests (Vitest, 95 % floor) for the pure modules: protocol validation, motion-set loading and
  `requires` rules, layer mixer, timeline easing, lip-sync analysis on synthetic vowels, CLI
  fallback, hook mapping and rate limit.
- E2E (Playwright `_electron`): launch with a fixture rig, send commands over the socket, assert
  `/v1/state` values and a transparent-corner pixel in `/v1/snapshot`.
- Manual: macOS here; Windows 11 via agy on the other machine (transparency, named pipe, tray).

## 11. Phases

Each phase ends with `pnpm check` green and a short demo.

| Phase | Builds                                                                                                   | Done when                                                                                             |
| ----- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| P0    | Spike: Electron window renders E-chan from an imported model folder; `echan import`                      | transparent over the desktop at 60 fps; §7 open point measured; CPU/GPU noted                         |
| P1    | Desktop pet: click-through, drag, scale, tray, cursor gaze, pat, persistence                             | daily-usable on macOS                                                                                 |
| P2    | Control server, CLI, `motions.json` cues and states, direct ops, queries, snapshot                       | every §5 example works from the CLI; unit + e2e green                                                 |
| P3    | `play-pcm`, scheduled playback, vowel lip sync, ffplay fallback, dialogue box, kyoten-voice `onChunk` PR | kyoten-voice speaks through her with matching mouth and bubble; voice still works with the app closed |
| P4    | Hook plugin, skill, tag mapping                                                                          | a Claude Code and a Codex session drive her; Haiku picks cues from the list                           |
| P5    | Windows 11 check, review round, security audit                                                           | Windows run passes; findings fixed                                                                    |

## 12. Decisions (2026-12-14)

1. Repo: local `~/Documents/GitHub/personal/echan-desktop` first; GitHub visibility is asked when
   the first push is due. The rig stays out of it either way.
2. Electron (§3.1).
3. Default 360 × 640 avatar area (window taller for the bubble), bottom-right of the primary
   display; level `floating` (not above full-screen apps).
4. Hook reactions on by default, with a tray switch.
5. Dialogue box added (§4.5), default on, switchable.

## 13. Risks

- 35 MB rig with 4096 textures in a small always-on-top window: GPU memory and battery. P0 measures;
  fallback is a 2048 texture export from live2d-from-image.
- Transparent-window quirks (macOS Spaces, Windows DPI scaling and DWM). P0 and P5 test them.
- Lip sync latency through socket → IPC → worklet: target < 80 ms added; the analyser reads the
  played samples, so mouth and sound stay together even when both are late.
- Parameter overrides are an undocumented runtime export (no header ships with PSD2Live 3.8.4); a
  runtime update could change their signature. The e2e suite checks them on every run.

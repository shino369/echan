# echan avatar — the desktop app

The Electron app that shows E-chan: a frameless, transparent, always-on-top Live2D window that
agents drive through a control protocol, at a cue level (one word from the motion set, for small
models) or a direct level (any rig parameter). How the app fits with the hook, the daemon, and the
voice engine is in [design.md](design.md); how to use and control her is in the
[README](../README.md), [skills/echan/SKILL.md](../skills/echan/SKILL.md) (avatar control), and
[skills/asmr/SKILL.md](../skills/asmr/SKILL.md) (ASMR and reading scripts). This page is the
reference for the rig, the app's internals, and the protocol.

## 1. The rig (E-chan v2.3)

The model comes from a PSD2Live single-file viewer (`Echan.html`), which inlines the PSD2Live web
player (`P2LPlayer`, WebGL 1, MIT), its WebAssembly runtime (MIT), and the rig with its textures.
None of it is Live2D's proprietary Cubism SDK. `echan import` extracts the rig and `web_ui.json`
and pairs them with the bundled runtime; `rig.json` records the inventory below.

- Canvas 1530 × 2720; hit areas `HitAreaHead`, `HitAreaBody`; no pose groups.
- Clips (`player.play(id)`): `modifier:m29…` = Idle (12 s loop), m30 Blink, m31 Nod (1.58 s),
  m32 Shake (1.67 s), m33 Talk (6.04 s babble). The id suffix is hex of `motion`; the model3.json
  motion groups give the names (`--model3` on import, kept as `clipAliases` in `rig.json`).
- Expressions (`player.expression(id)`, 0.5 s fades): `smile sad angry surprised shy sleepy
flustered teasing smug`, plus prop expressions `exp_moe_sleeve exp_tongue_toggle exp_droop_ears
outfit_kareshirt outfit_pop exp_paws` (the app drives props by parameter instead).
- 77 parameters, e.g. `ParamAngleX ±30`, `ParamAngleY ±20`, `ParamAngleZ ±15`, `ParamBodyAngleX/Y/Z
±10`, `ParamBodyLean ±10`, `ParamKnee 0..1`, `ParamEyeL/ROpen 0..2 (1)`, `ParamEyeBallX/Y`,
  `ParamA/I/U/E/O`, `ParamMouthOpenY`, `ParamOutfit 0..2`, `ParamArmPose`, `ParamPaws`,
  `ParamTongue`, `ParamEarDroop`, `ParamBlush (0.76)`, hair and accessory swing parameters.
- Player API: `create`, `play`, `expression`, `lookAt(x, y)`, `lipSync(level)`,
  `setParameter`, `parameterRanges`, `parameterValues`, `behaviors(flags)` (1 blink, 2 breath,
  4 gaze, 8 lip sync), `hitTest(clientX, clientY)`, `wind`, `resetSimulation`, `dispose`. The
  canvas is created with `alpha: true, premultipliedAlpha: true` and cleared to `(0,0,0,0)`, so a
  transparent window shows only the avatar.
- The original viewer wraps `player.update` and rewrites parameters every frame: body follow
  (`BODY_SHARE` X 0.28 / Y 0.3 / Z 0.33, 0.18 s lag), knee from pitch, breath, toggles (outfit
  kare-shirt/pop exclusive, hands up, paws requires hands up, tongue, droop ears), and vowel lip
  sync (LPC formants → `ParamA…O`, `VOWEL_OPEN` jaw levels). The app ports these as plain modules
  with unit tests (`src/shared/procedural.js`, `lipsync.js`, `motions.js`).

## 2. Model folders

A model folder holds:

```text
p2l.js  p2l_runtime.wasm  rig.p2lrt  web_ui.json  rig.json  [motions.json]
```

Imported models live in `<data>/models/avatars/<name>/` (`src/shared/models.js`); the built-in
E-chan model installed by `echan fetch` lives in `<data>/model/`. `<data>/config.json` `model`
names the model the app starts with (default `echan`, the built-in folder), and `ECHAN_MODEL=<dir>`
overrides it for one launch. Imported voice files live beside them in
`<data>/models/voices/<name>.voice.gguf` ([voice.md](voice.md)); `<data>/models/` holds only the
`avatars/` and `voices/` folders.

`echan import` writes a library folder from either a live2d-from-image single-file viewer
(`echan import <viewer.html> [--model3 <model3.json>]`) or a standard Live2D Cubism package
(`echan import <folder | model3.json>`). For a viewer only its `WEB_UI` JSON and `P2LRT` rig bytes
are read (up to 256 MB of HTML); the viewer's own JavaScript and WASM are never executed or copied
— the bundled runtime is written and validates the rig. Files are staged in a private sibling
folder and moved into place file by file: an existing folder keeps unrelated files, generated
files are overwritten with a backup restored if writing or activating the replacement fails, and a new folder appears
atomically, so a failed import leaves no partial model folder. Folder files are owner-only
(0700/0600). The folder name is the source's name (`Echan.html` → `Echan`,
the single `.model3.json` stem for a folder, else the folder name) cleaned of path-forbidden
characters and Windows reserved device names, or `--name <name>`; `echan` is reserved for the
built-in model. After importing, `echan import` selects the new model in `config.json` and asks a
running app to reload it; `--out <dir>` writes straight to a folder without changing the selection.

`echan model` lists the installed runnable models (a folder needs `p2l.js`, `p2l_runtime.wasm`,
`rig.json`, and `rig.p2lrt`) with the active one marked; `echan model <name>` saves the choice in
`config.json` and reloads a running app. The tray's **Model** radio submenu switches the same way.
If speech is playing, wait for it to finish before switching.
The tray's **Import** submenu picks a Cubism folder, viewer HTML, or voice sample with
`dialog.showOpenDialog` and runs the same CLI import (`echan import <path>` or `echan voice import
<audio> --use`), keeping the Import/Model/Voice menus disabled until it exits and showing a failure
in an error dialog. **Open models folder** opens `<data>/models/` (creating it on first use) so
`avatars/` and `voices/` can be managed by hand; `echan model <name>` picks up a hand-added folder
at once. The app uses
the folder's own `motions.json` when there is one, else the clone's when the rig can play it, else
a minimal set (idle, one cue per expression). The rig is the user's artwork and is never
committed.

### 2.1 Cubism import (`src/tools/import-model.js`, `src/tools/cubism/`)

A Cubism package is converted to P2LRT v2 at import time; nothing from Mochi2D is bundled or run.

- `moc3.js` reads `.moc3` v1–v6 (little or big endian): canvas, parameters, warp/rotation
  deformers, meshes, parts, draw groups, glues, blend shapes and constraints, colors.
- `convert.js` maps the moc3 to the P2L chunks `CANV PARM DEFM PART MESH GLUE DRAW TEXR PHYS CLIP
CEXT ROLE EXPR HITA POSE UDAT META` and companions: `motion3.json` → `CLIP`/`CEXT` (curve fades,
  PartOpacity/Model curves, events), `exp3.json` → `EXPR`, `physics3.json` → `PHYS` (X/Angle/Y
  sources), `pose3.json` → `POSE`, `userdata3.json` → `UDAT`, `HitAreas` → `HITA` (fallback:
  face mesh → `HitAreaHead`; topwear, else neck, else bottomwear → `HitAreaBody`), `cdi3.json` names.
- Referenced files must resolve inside the model folder (absolute paths, `..`, symlinks, and
  non-files are refused) with size caps (8 MB JSON, 64 MB texture, 256 MB moc3; optional companion
  JSON reads at most 256 files and 64 MB in total, textures at most 64 pages and 192 MB of distinct
  page files). `.moc3` counts are non-negative and parsed field arrays are capped at 512 MB. The
  moc3 pool ranges the converter reads are bounds-checked before looping or allocating (bands,
  keyforms, geometry, masks, draw groups, blend-shape targets, constraints, and object references),
  keyform counts, triangle indices, deformer kinds/band indexes and blend-shape base keys are
  checked, and keyform geometry is capped (2^23 grid cells per object and for gated grids over the
  model, 2^22 points per object, 2^25 per model, 2^22 copied records, 2^20 color-table entries,
  2^25 triangle indices). Identical gate axes are folded together, each ancestor part's guards and
  per-object axis expansion are charged to the record and step caps (2^20 gated steps), draw
  groups must form one tree of bounded depth and size, and deformer/part chains are iterative and
  depth-capped (1024). Malformed optional companions (including null or non-string entries) are
  skipped with a warning on stderr; motion curves with invalid segments and physics outputs with
  invalid or missing `VertexIndex` are skipped with a warning too.
- Clip ids are the motion group name (`Idle`) or `Group#index` (`Idle#0`); an empty motion group
  (`""`, common in VTube Studio exports) names each clip from its motion file stem
  (`mtnBody_angry`, duplicate stems suffixed `#1`). Ids stay unique across named groups and file
  stems in either order. `rig.json` `clipAliases` maps each named group to its first clip so
  `echan clip Idle` works. If a group alias shadows a clip id, `echan rig` lists a `raw:` reference
  for that clip. Expressions keep the PSD2Live id convention (file stem,
  `layout.smile.exp3.json` → `smile`).
- Inactivity: when a band binding value leaves its key range, Cubism hides that mesh or deformer
  (and its descendants). The converter adds guard keys around the Cubism thresholds
  `f32(first - 10^-decimals)` and `f32(last + 10^-decimals)` with opacity or glue intensity 0,
  stepped in float32 ULP space so every guard key is strictly ordered and at least the runtime's
  0.001 key snap away from its neighbour (the runtime checks the lower key first); a cutoff that
  lands within 0.001 of the last key moves that authored key down a few ULPs so the cutoff key is
  reachable, and a cutoff that rounds to the last key gets a guard just above it. When the
  tolerance is finer than the 0.001 snap (decimals ≥ 4), a single-key axis is centred on the
  reachable cutoff key with a guard below it, and a multi-key axis keeps its authored keys with a
  guard placed one snap above the last key. Ancestor part bands are folded into mesh opacity, so
  the runtime hides objects with the transition kept within 0.001.
- `importModel` and `importViewer` write `p2l.js` and `p2l_runtime.wasm` from the bundled MIT
  runtime (`src/tools/cubism/runtime/`, license in `LICENSE.txt`), `rig.p2lrt`, `rig.json` (from
  `inventoryRig`), and `web_ui.json` (`importViewer` keeps the viewer's; `importModel` writes a
  minimal one).
- Known limits: moc3 v6 offscreen render groups/composites are not mapped (drawn as nested part
  groups); a blend shape with several constraints uses P2L's product of limit weights rather than
  Cubism's minimum (DeepSeek, Kaguya, Teto and Zundamon have such shapes; differences appear only
  at intermediate parameter values); Cubism v5+ glue blend-shape targets are skipped with a warning
  (P2LRT GLUE has no binding form); advanced PSD2Live-only chunks (`BONE`, `SKIN`, `COLL`, `SIMS`,
  `PGUI`) are not generated.

## 3. The app

### 3.1 Main process (`src/main/`)

- Window: `transparent: true, frame: false, hasShadow: false, resizable: false, alwaysOnTop: true`
  at level `floating`, `skipTaskbar`, visible on all workspaces. A 360 × 640 avatar area at scale
  1 (the canvas aspect is 9 : 16) plus room for the dialogue box, bottom-right of the primary
  display; scale 50–400 % in 10 % steps.
- Click-through: the window ignores the mouse (`setIgnoreMouseEvents(true, { forward: true })`);
  the renderer reads the canvas alpha under each forwarded move and asks main to take clicks
  while the cursor is over her. Clicks on empty pixels reach the windows below.
- Gaze: polls `screen.getCursorScreenPoint()` every 33 ms and sends the cursor relative to her
  head, so her eyes and head follow the mouse anywhere on the screen (look mode `cursor`, toggled
  via the **Follow cursor** menu item).
- Single instance (`requestSingleInstanceLock`). Window position, scale, outfit, look mode, and the
  menu switches persist in `state.json` in the data folder.
- Switching the model (`Model` menu, `echan model <name>`, `POST /v1/model`) points the `echan:`
  protocol at the new folder atomically with the active folder, rejects in-flight renderer
  requests, and reloads the window, waiting for that load's `avatar:ready` (20 s timeout; a
  main-frame `did-fail-load`, renderer crash, or window close settles the load at once, and a new
  load supersedes earlier waiters). `config.json` is written only after the new model loads; on
  failure the previous folder and window are restored without touching `config.json` (rollback
  failures are logged). The tray **Import** submenu runs `echan import` / `echan voice import
--use` as a child process after a native file dialog (paths are passed after `--`).
- Assets load over a custom `echan:` protocol; the control server is §4.1.

### 3.2 Renderer (`src/renderer/`)

- Loads `p2l.js`, `p2l_runtime.wasm`, and `rig.p2lrt` from the model folder. `contextIsolation`,
  `sandbox`, no `nodeIntegration`, and a CSP of `default-src 'none'` with only `'self'` scripts,
  styles, fonts, and connections.
- The controller wraps `player.update` (the viewer's pattern) and runs the layer mixer (§5) once
  per frame before the runtime update.
- Pointer: drag moves the window, the wheel scales, a click on a head hit area (`HitAreaHead`, or
  any hit-area name containing `head`, as Cubism `HitAreas` may be named) plays `pat`, a click
  elsewhere `shy`, a double click `surprised`, right click opens the menu.

### 3.3 Audio and lip sync

- The daemon streams raw s16le mono to `POST /v1/audio`. The renderer schedules each chunk as an
  `AudioBufferSourceNode` back to back after a 100 ms lead (a `StreamClock` keeps where every
  sample plays), and the analyser reads the 2048 samples ending at the one heard now.
- The request returns once the last sample was heard, so the daemon knows when the reply ends.
- The analyser measures volume and estimates vowel weights from the audio being played. On rigs
  with a single `ParamMouthOpenY` jaw and all five normalized `ParamA/I/U/E/O` controls, the mixer
  varies jaw travel with the vowel. A loud “i” stays narrower vertically than a loud “a”.
  It blends neighboring vowels, drives the corresponding U/O rounding controls when available,
  and fades uncertain shapes. Other rigs keep their original volume and parameter mapping.
  On Emma r123, sustained vowels target the five shapes from the Lily demo. The renderer
  adjusts the open mouth's width, height, corners and rounding after the rig updates.
  Quiet syllables and transitions between sounds still follow the speech signal.
  A timed line containing only one Japanese vowel (for example, `いー`) identifies that
  vowel until the next line of the same stream. Volume and silence still come from the
  audio. Mixed lines and audio without matching line timing use the acoustic estimate.
- A new stream replaces the old one. Mute in the tray keeps lip sync and sets the output gain to 0.

### 3.4 Dialogue box

- For each spoken line the daemon posts `POST /v1/chunk`
  `{"generation","offset","text","cue"}`, where `offset` is the line's first sample in the stream.
  When the played position reaches it, the renderer shows the text and plays the cue its leading
  voice tag maps to (`motions.json` `tags`). An optional `cue` overrides that cue with a cue name,
  or `null` to play none (full control mode, `echan say --cue`).
- The line is typed out (at most 60 ms a character, done within 1.5 s) and then hidden. The box
  draws over her model, stays inside whatever part of the window is on screen, narrows to the
  visible width, and slides between the screen edges with its tail still pointing at her head.
  Near the top edge it drops toward her head, then flips below her head at full size with its
  tail pointing up, shrinking (to 40 %) only as a last resort.
- `{"text":"…","for":4}` (CLI `echan text "…"`) shows a line without audio; ≤ 200 characters,
  rendered with `textContent`, never as HTML. An optional `"tag"` plays that voice tag's cue too.
- On/off: the menu's "Speech bubble", `echan bubble on|off`, `echan ui bubble=on|off`, or
  `{"op":"ui","bubble":false}` (stored as `bubble` in `<data>/config.json`, default on). Off hides
  the box and skips bubble-only fallback while voice and lip sync go on.

## 4. Control protocol

### 4.1 Transport

- HTTP/1.1 over `control.sock` in the data folder (folder 0700, socket 0600) on macOS and Linux,
  and the per-user named pipe `\\.\pipe\echan-<user>` on Windows. There is no TCP port, and
  browsers cannot reach either, which removes CSRF and DNS rebinding without tokens.
- JSON requests at most 64 KB; audio up to 30 min of PCM per stream.
- `curl --unix-socket` works for debugging; the `echan` CLI is the supported client.

Routes: `GET /v1/health`, `/v1/rig`, `/v1/state`, `/v1/cues`, `/v1/snapshot?scale=`;
`POST /v1/command`, `/v1/chunk`, `/v1/model`, `/v1/audio`, `/v1/quit`.

`POST /v1/model` takes `{"name":"<model>"}` (an empty `{}` uses the model named in `config.json`),
loads the new model in the window first, and only then saves it in `config.json`, answering
`{"ok":true,"model":"<name>","dir":"<folder>"}`; a failed load restores the previous model and
leaves `config.json` unchanged, and an unknown or invalid name is a 400 with a `fix`.
`{"reload":"<name>"}` redraws the active folder if it matches the named library folder, without
saving a model selection.
`/v1/health` reports `model` (the active folder) and `modelName` (its library name, or `null` for
an `ECHAN_MODEL` folder outside the library).

### 4.2 Envelope

`POST /v1/command` takes one command or `{"batch":[…]}` (≤ 32). Every response is
`{"ok":true,…}` or `{"ok":false,"error":"…","fix":"…"}`; unknown keys are errors and the `fix`
lists the valid values, so a small model can correct itself in one retry. The CLI maps these to
exit codes (README, Control).

### 4.3 Cue level

```json
{ "cue": "teasing" }
{ "cue": "nod", "for": 2 }
{ "cues": ["surprised", "smug"] }
{ "state": { "outfit": "pop", "arms": "up", "ears": "droop" } }
{ "look": "cursor" }
{ "text": "やっほー", "for": 4, "tag": "[からかうように]" }
{ "hook": "pre_tool" }
```

- `cue`: a name from the motion set. `for` seconds (0.3–30) overrides the cue's own duration.
- `cues`: up to 4 played in order.
- `state`: persistent props, each a closed set of options; the `requires` rules apply (`paws: on`
  needs `arms: up` and `outfit: kareshirt`).
- `look`: `cursor` or a name from `motions.json` `looks` (`user screen left right up down away`).
- `hook`: `pre_tool`, `post_tool`, `post_tool_error`, `approval`, or `stop`, mapped through
  `motions.json` `hooks` (§6).

### 4.4 Direct level

```json
{ "op": "params", "values": { "ParamAngleX": 12, "ParamEyeLOpen": 0.3 }, "fade": 0.25, "hold": 2 }
{ "op": "timeline", "duration": 2.4, "loop": false,
  "tracks": { "ParamAngleX": [[0, 0], [0.6, 15, "easeOut"], [2.4, 0, "easeInOut"]] } }
{ "op": "release", "params": "all", "fade": 0.3 }
{ "op": "expression", "id": "smug" }
{ "op": "clip", "id": "Nod" }
{ "op": "behaviors", "blink": true, "breath": true, "idle": false }
{ "op": "ui", "bubble": true, "hooks": true, "mute": false }
{ "op": "define", "cue": "peek", "spec": { … }, "save": true }
```

- `params`: values are clamped to the rig's ranges (and reported back when clamped); without
  `hold` they stay until `release`.
- `timeline`: keyframes `[t, value, easing?]`, easing `linear | easeIn | easeOut | easeInOut |
step`; ≤ 80 tracks, ≤ 256 keys each, ≤ 60 s.
- `expression` / `clip`: an expression id or `null`; a clip name (`Idle`, `Blink`, `Nod`, `Shake`,
  `Talk`) or `null`.
- `define`: adds a cue in the same format as `motions.json` (any but `idle`); with `save` it is
  written to `motions.user.json` in the data folder, so a cue designed by a strong model becomes
  one word for a small one.

Queries: `/v1/rig` (parameters with ranges and defaults, clips, expressions, hit areas, cues,
states), `/v1/state` (current values, active cue, expression, held parameters, behaviors,
speaking, window), and `/v1/snapshot?scale=0.5` (a transparent PNG of her pose, which the CLI
writes to a file).

### 4.5 `motions.json`

One file defines everything the cue level can do ([motions.json](../motions.json)): `looks`
(gaze targets), `cues`, `states`, `tags` (voice tag → cue), and `hooks` (hook event → cue), plus
`idleClip` and `clipDurations`. A cue:

```json
"teasing": {
  "description": "playful teasing, pointing out the user's mistake",
  "expression": "teasing",
  "params": { "ParamAngleZ": 6, "ParamEarTilt": 0.3 },
  "look": "user",
  "duration": 3
}
```

Its keys are `description`, `expression`, `clip`, `params` (an overlay with its own `fade`),
`look`, and `duration`, after which she returns to `idle`. A state is
`{ "default": "<option>", "options": { "<option>": { "<param>": value } }, "requires": … }`.
Cues never change states.

## 5. Parameter arbitration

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

How the runtime combines writes (measured against the PSD2Live runtime):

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
`lookAt` and turns gaze off, and turns it back on after release. The overrides are an
undocumented runtime export (no header ships with PSD2Live 3.8.4), so the e2e suite checks them on
every run.

## 6. Hook reactions

The daemon turns tool and stop events into `{"hook":"<event>"}` (`post_tool_error` when the tool
reports a failure, `approval` for a permission prompt); `motions.json` `hooks` maps them to cues
(`pre_tool` → `focus`, `post_tool_error` → `worried`, `approval` → `surprised`, `stop` → `idle`).
The mixer skips a hook cue when hooks are
switched off (menu or `ui hooks=off`), while she is speaking (voice tags lead then), within 2 s of
the last one, or, for `pre_tool`, while another cue plays; a repeat of the playing cue extends it.
`stop` and `approval` are never rate-limited: an approval prompt follows `pre_tool` at once and
must still show.

## 7. Security

- Local only: socket 0600 in a 0700 folder, created under umask 177, or a per-user pipe; no TCP
  port. The renderer is sandboxed with no network: no host name resolves, only `echan:` (and
  `data:`/`blob:`) requests load, WebRTC may not use direct UDP, and every permission check is
  refused. The preload's listeners return nothing, so no part of `ipcRenderer` reaches the page.
- Every command is schema-checked with unknown keys rejected; numeric values are clamped to rig
  ranges; size, count, and duration limits as above; no `eval`; no file paths in commands (the
  CLI writes the `snapshot` file, not the app).
- `define … save` writes only `motions.user.json` in the data folder.
- Asset URLs are decoded per segment; an encoded `/`, `\`, NUL, `.` or `..` segment is refused.
  Names from the motion set are looked up as own keys only (`constructor` is not a cue).
- The copied kyoten hook and plugin CLI find the clone through `<data>/install.json`, and use it
  only when the file and the clone's files are owned by the user and not group- or
  world-writable.
- Trust: `echan import` always writes echan's bundled MIT runtime (`p2l.js`/`p2l_runtime.wasm`),
  never the viewer's own scripts. A model folder placed by hand under
  `<data>/models/avatars/<name>/` (or `ECHAN_MODEL=<dir>`) runs its own `p2l.js` in the renderer,
  so only put trusted folders there. On Windows a named pipe can be created first by another local
  user (the app then exits with an error; a client could reach the impostor). Accepted for a
  single-user desktop.
- Not limited (same-user clients only): audio and snapshot request rates, the number of saved
  cues.

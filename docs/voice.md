# echan voice — speaking replies

The voice half of echan. It speaks the coding agent's final Japanese reply aloud using local
[Drama-3-Japanese](https://huggingface.co/Aratako/Drama-3-Japanese) (`Q4_K` GGUF) or
[Irodori-TTS](https://huggingface.co/Aratako/Irodori-TTS-v4.1-Small) (`irodori-tts-mf` /
`irodori-tts` / `irodori-tts-large`, MIT, ~2 GB VRAM) on
[`speech.cpp`](https://github.com/nyosegawa/speech.cpp), with automatic emotion-tag selection,
2-stage ASR take verification, overlap-free interruption, custom user sample-voice import,
long-reply summarization, optional mid-task progress notes, and an optional full LLM rewrite
mode (`"jev": false`) that turns file paths and commands into natural spoken words.

It runs on **macOS (Apple Silicon / Metal)** and **Windows 11 (Vulkan, e.g. RTX 5090)**. The
supported agent CLIs, the hooks, and the voice/avatar switches are in the [README](../README.md),
and the daemon in [design.md](design.md); this page covers the engine, the models, the voices, and
`<data>/config.json` (`tts` object and top-level `progress` flag).

## Voice language

Japanese is the default. Choose **Voice language** in the tray or run the CLI
to persist one `tts.language` for replies, progress, previews and `say`.
The choice applies to mixed text too. There is no language detection or
translation. Use text in the language you select.

```sh
node cli/echan.js voice language       # show current selection
node cli/echan.js voice language en    # English
node cli/echan.js voice language zh    # Mandarin
node cli/echan.js voice language ja    # return to Japanese
```

Switching stops playback and cancels pending manual lines and previews, including those waiting
for the engine to start. It keeps the voice switch, Japanese model and voice settings. English and Mandarin read
cleaned text up to the reply or progress limit. Local expression rules run
without the Japanese writer or tagger. Both voices receive standard digits
and percent signs for full-width numbers. For large counts, Kitten can
use thousands separators while Vox reads the ungrouped digits. The bubble
keeps the original text. Keep speech.cpp running for Qwen3-ASR
verification of final and manual lines. `voice test` uses the daemon and needs
voice on. `voice status` shows the active language, speaker and ASR settings.
If the selected engine fails before playing any audio, the avatar can still
show the cleaned automatic reply when the bubble is enabled.

When automatic voice is on, the updated prompt hook sends an empty warm-up
signal so Kitten or Vox can start loading while the agent works. It sends
no prompt text. Refresh the installed hook if you use a copied Kyoten plugin.
Only one optional voice model runs at a time. It exits on stop, model switch
or after a minute idle. With progress enabled, Kitten and Vox stay warm
for up to five idle minutes.

Codex can begin speaking the latest progress note when a tool starts.
The post-tool hook handles late notes. English progress can use up to
300 characters by default, split into takes of up to 140 characters.
Japanese and Mandarin keep the 140-character progress budget. Set
`tts.progress.maxChars` to override the total for the selected language.
Both hooks respect the same cooldown,
deduplication and busy checks. English and Mandarin progress skip ASR
and the speech.cpp probe, keeping duration checks. Final replies can
interrupt progress. The first sentence of a longer automatic reply may
play while the rest is generated. Long English sentences can also start
at a comma before a connecting word such as "and" or "so".

### First use

Start with a working Japanese voice installation. The optional voices use the existing
speech.cpp engine for ASR. With **Voice** on, select **Voice language** in the tray
or avatar menu, or run one of the language commands above. With **Voice** off,
language selection stays offline for captions. The setup runs when you turn **Voice** on.
Japanese does not run this setup.

1. Review the missing files and download sizes. Approve to install them. English uses
   a private Python 3.12 environment, PyTorch and KittenML (several GB, depending on
   the platform), plus about 2.1 GB of weights. Mandarin uses llama.cpp and two
   VoxCPM2 files (4.95 GB total). The bundled reference voices need no download.
2. Follow the setup window or terminal. The first check synthesizes a short, fixed line
   locally. On first use, the menu offers **Play sample** and **Use voice**.
   Cancel or close to keep your current selection. Completed downloads can be reused.
   You can toggle **Speech bubble** and **Progress notes** during setup. A newer
   voice selection or an explicit **Voice** off takes priority.
3. Use the same menu or CLI to switch back. Normal speech, hooks and warm-up never
   install these dependencies. If setup fails, check disk space, network connectivity
   and any custom paths below, then retry.

To prepare files without changing your language or enabling voice, run one command.
Add `--yes` to approve that download in a noninteractive terminal. The same flag on
`voice language en` or `voice language zh` prepares the voice even with speech off.

```sh
node cli/echan.js voice setup en
node cli/echan.js voice setup zh
node cli/echan.js voice setup en-whisper   # optional, about 20.79 GB
```

Automatic runtime installation supports Windows x64, Apple Silicon and Linux x64.
E-chan checks SHA-256 before unpacking the pinned GitHub releases of uv and
llama.cpp under the app data folder. English packages come from PyTorch and PyPI,
and model files from Hugging Face. An existing interpreter, model cache or
llama-server can be reused. Custom paths and manual installation are described below.

Automatic VoxCPM2 and Drama 3 downloads check for hard link support before
transferring model data. If the check fails, choose a writable location that
supports hard links with `ECHAN_VOX_DIR` or `ECHAN_ENGLISH_DRAMA`, or place the
completed files manually. Setup never overwrites an existing model file.

### Experimental Mandarin

Mandarin uses VoxCPM2 with the bundled Sugar and Air references. Traditional and
Simplified text are both accepted. OpenCC converts Traditional characters
for synthesis and transcript checks only. The bubble keeps the original script.
Each automatic reply or progress note uses one local direction for all takes
and retries. Sugar keeps a common voice description across celebration, concern,
thoughtful progress, surprise and reassurance. A first take within
`tts.firstChunkChars` (35 by default) stays together. Longer openings can
still start with the first sentence. Setting `tts.style` to
`null` keeps the default Sugar delivery. Vox retries near-silent audio
when verification is enabled. Pronunciation can vary for names and technical
terms. The checker accepts common spoken forms of Arabic numerals,
percentages and temperatures.

For manual setup or custom paths:

1. Install a llama.cpp build with
   VoxCPM2 support in `llama-server` (tested with b13494). Set `ECHAN_VOX_SERVER`
   to the executable or use `~/.local/share/llama.cpp/b<build>/` or PATH.
2. Place `VoxCPM2-BF16.gguf` and `mmproj-VoxCPM2-BF16.gguf` from
   [VoxCPM2 GGUF](https://huggingface.co/ggml-org/VoxCPM2-GGUF) in
   `~/Models/VoxCPM2/` or set `ECHAN_VOX_DIR` to that directory.
   Set overrides in the daemon environment before startup.
3. With voice on, run `node cli/echan.js voice language zh` and
   `node cli/echan.js voice test "你回來啦？我剛泡了兩杯熱茶。"`.
   In control mode, `node cli/echan.js say --wait "[whisper] 閉上眼睛，好好休息。"`
   selects Air for that line. `[whispers]` and `[囁き]` work too. Other lines
   use Sugar. Air can retain a little voicing and background noise.

The worker starts a local server on a random loopback port with a temporary
API key. The text and reference stay on the machine.

### Experimental English

English uses **KittenTTS 2** with the Sweet Soft reference (`ref34`)
and seed 13 for the first take. For automatic replies and progress, local
rules choose an expression for each spoken segment. For example, "We did it!"
gets `[excited]`, "Let me check" gets `[contemplative]` and "Take a break" gets
`[tender]`. No tagger service is called. Kitten receives the tag, while
the bubble and ASR check use the original words.

Tagged first takes use Kitten's expressive preset. Retries and routine
statements use the stable preset. Setting `tts.style` to `null` disables automatic
expression. Manual `say` lines, previews and approval prompts stay untagged
by these rules.

Final replies and manual speech still use ASR when enabled. For verification,
E-chan compares common spoken forms of numbers, measurements, percentages
and names such as Tailscale. The bubble keeps the original spelling.

On the tested CUDA stack (KittenML 0.9.9, PyTorch 2.11.0, Transformers
5.27.1), automatic first takes can replay the decoder with CUDA graphs.
The worker reuses a single CUDA stream and graph memory pool across sequential
requests. Each generation captures its own graph to keep the decoder cache
separate. After returning each take, the CUDA worker releases unused cached
blocks when reserved memory exceeds live allocations by more than 1 GiB.
The model weights stay resident while the worker is warm. The static cache
can change individual samples even with the same seed.
Set `ECHAN_KITTEN_CUDA_GRAPH=0` before starting the daemon to opt out.
Other versions, manual lines and retries use the ordinary Kitten decoder.
A failed capture or invalid output also falls back to that decoder. This does not affect Japanese, Mandarin or Drama whispers.

To check GPU memory after setup, set `ECHAN_KITTEN_TEST_CACHE` to the local
Kitten model cache and run `python -I -B test/voice/kitten_test.py` in the
Kitten environment. The optional CUDA test runs offline on the versions
above and checks reserved memory across 20 identical generations.
It limits the test process's PyTorch allocator to 6 GiB and skips when
there is insufficient headroom for a 2 GiB safety margin or when CUDA
graphs are disabled.

#### Manual English setup

First set up Japanese speech below. Run `node cli/echan.js voice english` to see
the interpreter and cache paths. Use a dedicated Python 3.12 environment.
On Windows with an RTX 5090, the tested setup in PowerShell is

```powershell
$kitten = Join-Path $env:APPDATA 'echan\kitten'
uv venv --python 3.12 "$kitten\venv"
uv pip install --python "$kitten\venv\Scripts\python.exe" --index-url https://download.pytorch.org/whl/cu130 torch==2.11.0 torchaudio==2.11.0
uv pip install --python "$kitten\venv\Scripts\python.exe" kittenml==0.9.9 transformers==5.27.1
```

With a custom data folder, put `kitten/venv` under `ECHAN_HOME`. Alternatively,
set `ECHAN_KITTEN_PYTHON` to an existing interpreter and `ECHAN_KITTEN_CACHE`
to its model cache. The CLI and daemon must inherit the same environment.
Restart the daemon after changing those paths. Model files are local to this
machine. See the [KittenTTS 2 model and license](https://huggingface.co/KittenML/kitten-tts-2)
before use. Powered by KittenML.

```sh
node cli/echan.js voice english on
node cli/echan.js voice on
node cli/echan.js voice test "Hey, Shino! How's your morning going?"
node cli/echan.js voice english off
```

`voice english on` now uses the same setup and local voice check before
selecting English. It leaves the master voice switch unchanged. For unattended
setup and selection, use `voice language en --yes`.
Subsequent Kitten synthesis runs offline. `voice english off` returns
English to Japanese and leaves Mandarin selected if already active.
Legacy `tts.english: true` selects English until you set `tts.language`.

#### English whispers

Explicit `[whisper]`, `[whispers]` or `[囁き]` at the start of an English
`say` line selects the Night Train voice and multilingual **Drama 3**.
The other E-chan tags (including `[gentle]` for `[優しく]`) select avatar cues
with the normal Kitten voice. Use one leading tag. The Kitten clone alone
does not produce a reliable whisper.

The first explicit English whisper in control mode asks before downloading the
separate model. Use `voice setup en-whisper --yes` before unattended sessions.
The first check also loads Drama 3 to verify a short whisper, including when you
provide your own file. Changing settings during setup cancels the pending line.
For manual installation, use speech.cpp with worker protocol 4 (tested with
0.20.0) and download [Drama 3 Q4_K](https://huggingface.co/sakasegawa/drama-3-GGUF)
to `~/Models/drama-3/Drama-35B-A3B-v3-Q4_K.gguf` or set
`ECHAN_ENGLISH_DRAMA` to its absolute path. Built with Fish Audio.
Allow memory for the 20.79 GB model **in addition** to the main engine.
Use a small Japanese model such as Irodori v5 PDD2 alongside it.

```sh
# With both voice and English on
node cli/echan.js control on
node cli/echan.js say --wait "[whisper] You can rest your head on my shoulder."
node cli/echan.js control off
```

The bundled reference files are synthetic E-chan clips. Normal speech uses
`src/voice/voices/echan-en-ref34.wav` and the matching transcript in
`kitten.py`. The whisper uses `src/voice/voices/english/echan-en-whisper.voice.gguf` and honors the
configured speech device. Neither
overwrites the imported voice library or the Japanese speaker selection.

---

## 1. Architecture & Design Logic

### 1.1 End-to-End Pipeline

```mermaid
flowchart TD
    A["Stop hook (final reply)"] --> B["hooks/echan/hook.js (~60 ms, fail-open) -> daemon"]
    A2["PostToolUse / PostInvocation (optional progress: true)"] --> B2["Dedup step/uuid + cooldown + skip-while-playing"]
    B2 -- "New progress note" --> E2["toSpeech() within progress budget (+ raw note when jev: false)"] --> F
    A3["PermissionRequest (Claude Code / Codex) or DSH approval/request"] --> E3["approvalLine(): fixed line by tool kind and harness"]
    E3 --> A4["Untagged speech or the complete line in the dialogue box"]
    B --> C{"Engine up & >= 20% Japanese?"}
    C -- "Engine down" --> Z["Start it (voice.js on), or the dialogue box if it will not start"]
    C -- Yes --> D["Read reply: last_assistant_message or transcript_full.jsonl"]
    D --> E["toSpeech(): drop code, paths, tables, URLs, secrets"]
    E --> F["Daemon runner: one job at a time"]

    F --> G["A new job cancels the one playing"]
    G --> H{"shouldUseSpoken(): jev: false, or (long final reply & speak != full)?"}

    H -- "No (jev: true, short reply / progress)" --> I["pickTags(): Jev (~0.3s) -> agent / agy / local -> rules fallback"]
    I --> J["packPart() AFTER tagging: pack <= 45ch, chunk <= 50ch, first <= 35ch"]

    H -- "Yes" --> K["spokenParts(): rewrite into tagged lines (per-harness writer or local)"]
    K --> L["parseSpoken() + packPart() (first <= 35ch)"]

    J --> M["Per chunk: POST /v1/audio/speech (Drama-3-Japanese + voice.gguf)"]
    L --> M

    M --> N{"2-stage QA: looksCut() + Qwen3-ASR heardAll()?"}
    N -- Pass --> Q["polishPcm(): trim outer silence (30 ms margin) + 12 ms edge fade"]
    N -- "Fail & retries left" --> O{"Multi-sentence chunk?"}
    O -- Yes --> P["Split sentence-by-sentence, keeping tag"] --> M
    O -- No --> R["Retry with random seed (max 2 retries, score every take)"] --> M
    N -- "Retries exhausted" --> S["Pick highest-scoring take (never blindly play a cut take)"] --> Q

    Q --> T["Stream to the app (avatar on: lip sync + timed lines) or to one ffplay"]
```

Approval notifications skip text shaping and tagging. Claude Code and the native DSH plugin use
「おじさん、コマンドの許可待ちだよ」 for commands. Codex can review a request automatically, so it
uses 「おじさん、コマンドの許可を確認中だよ」 even when no prompt appears. The same cancellable
runner delivers the `approval` cue and the line. With the avatar and dialogue box enabled, it
shows the complete line when voice is off, during engine startup, or if synthesis fails before
playback. When only voice is available, the job waits for the engine.

### 1.2 Overlap-Free Interruption

The daemon runs one speaking job at a time. A new reply cancels the job playing: its sink stops
(the app's stream, or ffplay), and the old job's next `isAlive()` check ends it, even while it was
still tagging, summarizing, or synthesizing. Nothing waits on a lock or a process kill, so the new
reply starts at once. `echan voice stop` / `off` stop it through the daemon. The engine itself is
the one process still tracked by PID (`state/server.pid`, stopped by `proc.js`; on Windows the PID
is verified in one batched `powershell.exe` CIM call before the kill).

### 1.3 Key Design Decisions & Measurements

| Area                                  | Design decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Why                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Engine lifecycle**                  | `echan voice on` / `off`, or the tray's Voice item. With voice on and the engine stopped, the daemon runs `voice.js on` before a reply (once a minute at most after a failure). Engine commands run one at a time (`state/engine.lock`). Each synthesis request aborts after `synthTimeoutMs` (45 s).                                                                                                                                                                                                                                | `speech serve` with Drama `Q4_K` + `qwen3-asr-0.6b` holds ~21–24.5 GiB RAM/VRAM. Ready in ~6–7.7 s once warm; RTX 5090 runs at RTF 0.28–0.34 (streaming TTFA 93–104 ms). The timeout keeps a stalled engine from wedging the daemon's speaking job, which would mute every later reply and progress note.                         |
| **Text shaping (`speech.js`)**        | Drops fenced code, tables, box-drawing trees, HTML, URLs, file paths, and secrets; keeps short inline identifiers; turns `♡` between kana/kanji into `。`; removes counter spaces (`5 通り` → `5通り`) while keeping spaces around Latin words; upper-cases vowel-less acronyms (`pnpm` → `PNPM`).                                                                                                                                                                                                                                   | Drama-3-Japanese drops numbers before spaced counters, mumbles underscored identifiers, and runs sentences together when `♡` is stripped without punctuation. Replies under 20% Japanese (`MIN_JAPANESE_SHARE = 0.2`) are skipped so English replies or pre-language-guard replies stay silent.                                   |
| **Tag first, pack second (`say.js`)** | Run `pickTags()` on individual sentences first, then `packPart()` consecutive same-tag sentences (`packChars: 45`, `chunkChars: 50`, `firstChunkChars: 35`).                                                                                                                                                                                                                                                                                                                                                                         | Packing _before_ tagging merged different emotions into one take and collapsed short replies to 1 item (skipping Jev/agent tagging). Keeping chunks `<= 50` chars sharply reduces Drama early-EOS / dropped words, and capping chunk 1 at `<= 35` chars cuts time-to-first-audio while later chunks synthesize in the background. |
| **Style taggers (`tag.js`)**          | Default: **TypeSafe Jev** (`jev-1.14.0`, ~0.3 s, 39/40 on structured `covers`/`not` criteria). Fallbacks: headless **agent** (Claude Haiku / Codex Luna / Antigravity `gemini-helium-low`), **local** (`llama-server` + JSON schema enum), and instant **keyword rules**.                                                                                                                                                                                                                                                            | Request 1 waits at most `firstWaitMs` (1000 ms) so a slow tagger never blocks speech; Jev answers well within that budget. Tags come from a closed allowlist (`style.tags`), so untrusted reply text can never inject arbitrary bracketed prompts.                                                                                |
| **Long replies (`spoken.js`)**        | Replies over `spoken.minChars` (200 chars) are rewritten into 1–5 tagged sentences (`speak: "summary"`): opening, main points / question, and closing remark verbatim when short (`<= 40` chars). With `"jev": false`, every reply and progress note takes this path (progress notes use a 1–2 sentence prompt capped at `progress.maxChars`).                                                                                                                                                                                       | Across 348 real workspace replies, median shaped length was 584 chars and stripping code left grammatical holes. Summarizing keeps spoken feedback concise and natural; the full-rewrite mode also turns file paths and commands (which `toSpeech()` drops) into spoken words.                                                    |
| **2-stage take QA (`say.js`)**        | Stage 1: `looksCut()` checks duration `>= 0.3 s` and mora-weighted speed `<= 9` weighted chars/s (kanji = `1.3`, kana/digits = `1.0`, Latin = `0.5`); on Irodori-TTS, `tailSounding()` also flags a take whose last 50 ms are within 35 dB of its loudest 50 ms. Stage 2: the `asr` model (`qwen3-asr-0.6b` by default, `cohere-transcribe-2.0`, or off — §6.3) checks sentence endings in order (ignoring trailing small kana `っぁぃぅぇぉ` omitted by ASR) **and** normalized character coverage `>= 65%` for takes `>= 8` chars. | Endings catch early-EOS cuts; coverage catches dropped openings and mid-sentence words despite kanji/kana spelling differences. Multi-sentence failures split sentence by sentence; every retry attempt (including the last) is scored so the best take always plays.                                                             |
| **Smooth boundaries (`say.js`)**      | `polishPcm()` trims outer near-silence (preserving a 30 ms margin) and applies a 12 ms linear fade-in/out; `lazyPlayer()` feeds `leadMs` (400 ms) for Bluetooth wake-up, `gapMs` (500 ms) between takes, silence keepalive during retries, and 500 ms end drain.                                                                                                                                                                                                                                                                     | Prevents Bluetooth first-mora clipping, clicks at chunk boundaries, and SDL audio callback stalls when a retry takes longer than the queued buffer.                                                                                                                                                                               |
| **Security & isolation**              | No shell anywhere (`spawn` with argv arrays); loopback-only engine/local URLs; HTTPS-only Jev URL; API key never logged or stored in config; headless agents run from `os.tmpdir()` with tools disabled and `KYOTEN_VOICE_TAGGER=1` + `KYOTEN_MEMORY_EXTRACT=1` to prevent hook recursion or memory pollution.                                                                                                                                                                                                                       | Defense in depth against prompt injection from reply text and accidental secret leakage.                                                                                                                                                                                                                                          |

---

## 2. Prerequisites & Required Models

### 2.1 `speech.cpp` (v0.11.4 or later; v0.15.0 or later for Irodori-TTS v5 and Cohere Transcribe 2.0; v0.19.0 or later for the v5 PDD models)

Drama-3 and Irodori-TTS v4.1 run on 0.11.4. The `irodori-tts-v5` presets and the
`cohere-transcribe-2.0` checker need **0.15.0 or later**, and `irodori-tts-v5-pdd4` /
`irodori-tts-v5-pdd2` (with their distilled codec decoders) need **0.19.0 or later**: update an
existing install with `speech update`.

**With echan:** `node cli/echan.js voice install` downloads speech.cpp's official installer
script (`install.ps1` or `install.sh`) and runs it (with `--version X.Y.Z` when given), so the
release lookup, `SHA256SUMS` check, unpacking, and install layout below stay speech.cpp's own.
The installer adds its bin folder to `PATH` unless you pass `--no-modify-path`; echan finds the
engine at its default path either way. It installs no weights (§2.3), and needs PowerShell on
Windows or `sh`, `curl`, and `unzip` on macOS and Linux.

- **macOS (Apple Silicon / Metal):**
  ```bash
  curl -fsSL https://raw.githubusercontent.com/nyosegawa/speech.cpp/main/install.sh -o /tmp/speech-install.sh
  less /tmp/speech-install.sh   # inspect before running
  bash /tmp/speech-install.sh
  ~/.local/bin/speech --version
  ~/.local/bin/speech devices
  ```
- **Windows 11 (official Vulkan build — do NOT use CUDA with `Q4_K`, which overflows in FP16):**
  ```powershell
  # PowerShell 7+
  $f = Join-Path $env:TEMP "speech-install-$(Get-Random).ps1"
  curl.exe -fsSL https://raw.githubusercontent.com/nyosegawa/speech.cpp/main/install.ps1 -o $f
  Get-Content $f | Out-Host -Paging   # inspect before running
  & $f -NoModifyPath
  & "$env:LOCALAPPDATA\Programs\speech.cpp\current\speech.exe" --version
  & "$env:LOCALAPPDATA\Programs\speech.cpp\current\speech.exe" devices   # expect Vulkan0 = GPU
  ```

### 2.2 `ffmpeg` & `ffplay` (FFmpeg 5.1+ for `-ch_layout`)

- **macOS:** `brew install ffmpeg`
- **Windows (PowerShell 7+):**
  ```powershell
  winget install -e --id Gyan.FFmpeg
  # Open a new terminal, then verify:
  ffplay -version
  ffmpeg -version
  ```

### 2.3 Required Models

| Model                                                                                                                                                 | Size        | Purpose                                                                                                                                                  | Default location / loading                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **Drama-3-Japanese `Q4_K` GGUF**                                                                                                                      | ~22.4 GB    | Most expressive Japanese TTS (`Drama-35B-A3B-Japanese-v3-Q4_K.gguf`, default)                                                                            | `~/Models/drama-3-japanese/` (manual download below)                   |
| _Alternative:_ **Irodori-TTS** (`irodori-tts-mf`, `irodori-tts`, `irodori-tts-large`, `irodori-tts-v5`, `irodori-tts-v5-pdd4`, `irodori-tts-v5-pdd2`) | ~1.1–3.9 GB | Lightweight MIT Japanese TTS (~2.5–3 GB VRAM; coexists with local LLMs on 24–32 GB GPUs; v5 needs speech.cpp 0.15.0+, v5 PDD 0.19.0+)                    | Auto-downloaded & cached by `speech serve` on first `echan voice on`   |
| **Qwen3-ASR-0.6B** (`qwen3-asr-0.6b`)                                                                                                                 | ~0.84 GB    | Take verification for dropped words / early EOS, and auto-transcription during `echan voice import` (optional: `echan voice asr off` disables it — §6.3) | Auto-downloaded & cached by `speech serve` on first `echan voice on`   |
| _Alternative checker:_ **Cohere Transcribe 2.0** (`cohere-transcribe-2.0`)                                                                            | ~2.29 GB    | Take verification with fewer false alarms (`echan voice asr cohere`, speech.cpp 0.15.0+ — §6.3)                                                          | Auto-downloaded & cached by `speech serve` on first `echan voice on`   |
| **Voice files** (`voices/echan*.voice.gguf`, `voices/echan*-irodori.voice.gguf`)                                                                      | ~9–225 KB   | Built-in voices `echan` (default) and `echan-calm` for Drama-3 and Irodori-TTS (replaceable with your own sample — see §5)                               | Bundled in `src/voice/voices/`; your own go in `<data>/models/voices/` |
| _Optional:_ `Qwen3.5-4B-Q4_K_M.gguf`                                                                                                                  | ~3 GB       | Only if using `"tagger": "local"` or `"spoken.writer": "local"` with `llama-server`                                                                      | `~/Models/llm/Qwen3.5-4B-Q4_K_M.gguf`                                  |

> **License note:** Drama-3-Japanese is released under the Fish Audio Community License
> (personal/non-commercial use). Model weights are never committed to git; download them directly
> from Hugging Face.

**Download & verify Drama-3-Japanese `Q4_K`:**

- **macOS / Linux:**
  ```bash
  mkdir -p ~/Models/drama-3-japanese && cd ~/Models/drama-3-japanese
  B="https://huggingface.co/StudioYebisu-ship-it/Drama-3-Japanese-speech-cpp-gguf/resolve/main"
  N="Drama-35B-A3B-Japanese-v3-Q4_K.gguf"
  curl -fL -C - --retry 5 -O "$B/$N" -O "$B/$N.json" -O "$B/SHA256SUMS.txt" -O "$B/LICENSE"
  grep -E "($N|$N\.json)$" SHA256SUMS.txt | shasum -a 256 -c -
  ```
- **Windows (PowerShell 7+):**
  ```powershell
  $m = "$HOME\Models\drama-3-japanese"
  New-Item -ItemType Directory -Force $m | Out-Null
  Set-Location $m
  $B = "https://huggingface.co/StudioYebisu-ship-it/Drama-3-Japanese-speech-cpp-gguf/resolve/main"
  $n = "Drama-35B-A3B-Japanese-v3-Q4_K.gguf"
  curl.exe -fL -C - --retry 5 -O "$B/$n" -O "$B/$n.json" -O "$B/SHA256SUMS.txt" -O "$B/LICENSE"
  foreach ($x in $n, "$n.json") {
    $want = (Select-String -Path SHA256SUMS.txt -Pattern ([regex]::Escape($x) + '$')).Line.Split(' ')[0].ToLower()
    $got = (Get-FileHash -Algorithm SHA256 $x).Hash.ToLower()
    "$x : " + $(if ($got -eq $want) { 'OK' } else { "MISMATCH ($got)" })
  }
  ```

---

## 3. Install

The voice comes with echan and its hooks ([README](../README.md#setup)). Two voice-specific
steps:

- Bring an existing kyoten-voice config along with
  `node cli/echan.js setup --voice-config <kyoten-voice config.json>` (imports into the `tts`
  section of `<data>/config.json` when `tts` is not configured yet).
- To hear or display mid-task progress notes (`PostToolUse`, agy `PostInvocation`), toggle
  `Progress notes` in the avatar menu, run `echan progress on`, or set top-level `"progress": true`
  in `<data>/config.json`.
- Approval notifications need no extra setting. Follow the [upgrade steps](../README.md#upgrading-to-approval-notifications)
  to refresh standalone or kyoten hooks, restart the daemon and reload a running avatar.
  DSH announces approvals through its native plugin. agy has no approval hook.

---

## 4. API Key Setup (TypeSafe Jev Tagger)

The default style tagger is **TypeSafe Jev** (`jev-1.14.0`, ~0.3 s per call, best accuracy on
short replies). Without a key, echan falls back automatically to the headless agent tagger
(or keyword rules if that fails). Never commit, log, or echo the key.

> **No key, or want file paths and commands spoken as words?** Set `"jev": false` in
> `config.json`. Jev is then never called, and every reply and progress note is rewritten by the
> configured writer (Claude Code → Haiku, Codex → Luna, DSH → active model, `agy` → `gemini-helium-low`).
> Slower (an LLM call per reply: ~1–3 s for Haiku/Luna, ~4–10 s for `agy` on Windows), but
> `utils/plugins/hooks.js に cli を足すよ` is spoken as 「プラグインのファイルに cli を足すね」
> instead of a sentence with a hole in it. See §6.2.

- **macOS (Keychain — prompts securely, nothing in shell history):**
  ```bash
  security add-generic-password -a "$USER" -s typesafe-api-key -w
  ```
- **Windows (PowerShell 7+ — masked prompt, nothing in shell history or screen):**
  ```powershell
  $k = Read-Host 'TYPESAFE_API_KEY' -MaskInput
  [Environment]::SetEnvironmentVariable('TYPESAFE_API_KEY', $k, 'User')
  $env:TYPESAFE_API_KEY = $k
  Remove-Variable k
  ```
  Open a new terminal (or restart your agent CLI) so child processes inherit `TYPESAFE_API_KEY`.

Verify safely (prints only whether a key was found, never the key itself):

```bash
node cli/echan.js voice status
# Expect: tagger: jev (key found)
```

---

## 5. Choosing or Importing Your Own Voice

echan supports **four ways** to pick the speaking voice:

| Option                                                  | Best for                                                                    | What you need                                                                           |
| ------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **1. Built-in voice** (`echan`, `echan-calm`)           | Zero setup                                                                  | Nothing — works out of the box; switch with `echan voice voice <name>` (§5.0)           |
| **2. Your own sample recording** (`echan voice import`) | Cloning a custom voice clip (`.wav`, `.mp3`, `.m4a`, `.flac`, `.ogg`, etc.) | An 8–15 s clean Japanese audio clip + its transcript (or auto-ASR)                      |
| **3. AI-designed voice from text** (`echan voice make`) | Designing a brand-new synthetic voice from a Japanese caption               | Running engine (`echan voice on`) + `make.caption` / `make.line` in `config.json`       |
| **4. Existing `.voice.gguf` file**                      | Sharing a voice across macOS & Windows                                      | Copy the 13 KB `.voice.gguf` file (compatible with any Drama 3 model sharing the codec) |

### 5.0 Built-in Voices (`echan voice voice`)

A built-in voice name picks the voice file that matches the engine: Drama-3 has its own codec,
while Irodori-TTS v4.1 and v5 share one, so one Irodori file serves both.

| Voice             | Drama-3 file                   | Irodori-TTS file                       | How it was made                                                                                                                                                                                                            |
| ----------------- | ------------------------------ | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `echan` (default) | `voices/echan.voice.gguf`      | `voices/echan-irodori.voice.gguf`      | The original E-chan voice                                                                                                                                                                                                  |
| `echan-calm`      | `voices/echan-calm.voice.gguf` | `voices/echan-calm-irodori.voice.gguf` | Calmer and lower (pitch median 260–305 Hz). Designed on Drama-3 from a caption, then a voice file from one 9.9 s take; the Irodori file is 8 Drama takes of that voice (70 s), likeness 0.82–0.84 to the Drama voice on v5 |

```bash
node cli/echan.js voice voice              # list the voices, * marks the active one
node cli/echan.js voice voice echan-calm   # write "voice" to config.json (reloads a running engine)
```

`echan voice voice` drops a built-in `voiceFile` from `config.json`. A `voiceFile` of your own always
wins over the voice name; the command says so when one is set.

### 5.1 Preparing a Good Sample Recording (for `echan voice import`)

The quality of the reference clip directly controls voice stability, pronunciation, and style:

- **Length:** **8 to 15 seconds** of continuous speech (2–3 natural sentences). Under 5 s weakens
  timbre consistency; over 25 s slows down the first request's KV prefill without improving quality.
- **Audio cleanliness:** Dry voice with **no background music, no heavy reverb, and minimal room
  noise**. Trim long dead air from the start and end.
- **Format:** 16-bit mono 44.1 kHz `.wav` works directly. Other formats (`.mp3`, `.m4a`, `.flac`,
  `.ogg`, stereo, 48 kHz) are **automatically converted via `ffmpeg`** by `echan voice import`.
- **Delivery & tone:** Record in the **baseline delivery** you want for everyday replies (calm,
  bright, gentle, whispered, etc.). Drama 3 inherits baseline energy, pacing, and microphone
  proximity from the sample, and then shifts expression per line via `[tags]`.
- **Exact transcript matters:** Drama 3 aligns the reference audio against `--transcript`. Match
  what was actually spoken (including particles and endings); mismatches cause dropped words or
  unstable starts.
- **Loudness:** `speech voice` automatically normalizes the clip to `-16 LUFS` (matching Drama 3's
  training loudness). Pass `--keep-loudness` for intentionally soft/whispered samples if automatic
  normalization makes breath noise too loud, or `--lufs -20` for a gentler level.
- **Respect consent & rights:** Only clone voices you have permission to use.

### 5.2 Importing Your Sample Voice (`echan voice import`)

`echan voice import` encodes your recording on CPU (99 dB SNR, official encoder precision) — it can
run safely even while `speech serve` is active on the GPU.

#### Step 1 — Run `echan voice import`

- **With an explicit transcript (most accurate):**
  ```bash
  node cli/echan.js voice import ./samples/myvoice.wav \
    --transcript "おはよう、おじさん。今日もいっしょにがんばろうね。わからないことがあったら、いつでも聞いてね。" \
    --name myvoice \
    --use
  ```
- **From a UTF-8 text file (recommended on Windows for long Japanese transcripts):**
  ```powershell
  # Save exact transcript as UTF-8 (no BOM) in transcript.txt, then:
  node cli/echan.js voice import .\samples\myvoice.m4a `
    --transcript-file .\samples\transcript.txt `
    --name myvoice `
    --use
  ```
- **Auto-transcribe with the running engine (`qwen3-asr-0.6b`):**
  If `echan voice on` is running and you omit `--transcript`, `echan voice import` sends the WAV to
  `/v1/audio/transcriptions`, prints `auto-transcribed: ...`, and builds the voice file:
  ```bash
  node cli/echan.js voice import ./samples/myvoice.mp3 --name myvoice --use
  ```
  > Check the printed `auto-transcribed:` line carefully. If ASR misheard a word, re-run with
  > `--transcript "<corrected text>"` for best quality.
- **Keep whispered / soft sample dynamics:**
  ```bash
  node cli/echan.js voice import ./samples/whisper.wav \
    --transcript-file ./samples/whisper.txt \
    --name whisper \
    --keep-loudness \
    --use
  ```

The voice file is saved as `<data>/models/voices/<name>.voice.gguf` (macOS
`~/Library/Application Support/echan/models/voices/`, Windows `%APPDATA%\echan\models\voices\`),
next to the imported avatar folders under `<data>/models/avatars/`; `--out <file>` writes somewhere
else. The tray's **Import → Voice sample…** item opens the file dialog and runs the same import
with `--use`. It imports a Japanese voice, so the item reads **Japanese voice sample…**
when English or Mandarin is selected. A running engine transcribes the sample automatically.
Otherwise, use the CLI with `--transcript`. In Japanese mode the tray's **Speaking voice** menu
and `echan voice voice` (no name) list the files there. Use `echan voice voice <name>` to pick one. Voice names are 1–80 folder-safe
characters, including Japanese. The built-in names `echan` and `echan-calm` are reserved; a
recording whose name matches one gets `-custom` appended. If a name already exists in the library,
rename the recording or pass a different `--name`. Own voice files dropped into `voices/` or
`models/voices/` are listed when their name is folder-safe (no leading `-` or dot, no `=`, no
trailing dot or space, no control or Windows-forbidden characters, no reserved device names) and
their codec matches the current engine.

What `--use` does: merges `"voice": "<name>"` and `"voiceFile"` into `<data>/config.json` (the
`tts` object) without overwriting your other settings, then reloads a running engine; a file
outside `src/voice/` is stored as an absolute path with `/` separators. Omit `--use` if you only
want to generate the `.voice.gguf` file and switch manually later.

#### Step 2 — Reload the engine and test

If you passed `--use` and the engine was already running, Step 1 reloaded it; if the engine was
stopped, start it with `voice on`. If you omitted `--use`, reload it here:

```bash
node cli/echan.js voice off   # only needed when the engine was already running
node cli/echan.js voice on
```

Then check and test:

```bash
node cli/echan.js voice status
node cli/echan.js voice test "こんにちは、新しい声でちゃんと聞こえてる？"
```

### 5.3 Designing a New Synthetic Voice (`echan voice make`)

1. Edit `make.caption` (Japanese voice description) and `make.line` (a neutral 10–15 s line with no
   bracketed tags) in `src/voice/config.json`.
2. With the engine on, generate 6 candidate takes (seeds 1–6):
   ```bash
   node cli/echan.js voice make
   ```
   On Irodori-TTS v5 the caption goes out as `voice_caption` (v5 reads `instructions` as the way
   of speaking, not the voice); on v4.1 it goes out as `instructions`.
3. Listen to `src/voice/voices/candidates/take-1.wav` … `take-6.wav`, then lock
   your favorite:
   ```bash
   node cli/echan.js voice make --pick 4
   node cli/echan.js voice off && node cli/echan.js voice on
   ```

### 5.4 Using an Existing `.voice.gguf` File

Copy your `.voice.gguf` (~13 KB) into `<data>/models/voices/` (the tray's **Open models folder**
opens `<data>/models/`) and point `config.json` at its absolute path with forward slashes:

```json
{
  "tts": {
    "voice": "myvoice",
    "voiceFile": "C:/Users/you/AppData/Roaming/echan/models/voices/myvoice.voice.gguf"
  }
}
```

`echan voice voice myvoice` finds `<data>/models/voices/myvoice.voice.gguf` and writes that path
for you. A file copied into `src/voice/voices/` instead uses the relative `"voiceFile":
"voices/myvoice.voice.gguf"` (relative paths resolve against `src/voice/`).

Then run `node cli/echan.js voice off` and `on`. Because `.voice.gguf` stores
codec tokens rather than platform-specific tensors, the same file works on both macOS and Windows
with any Drama 3 quantization sharing that codec.

---

## 6. Configuration (`<data>/config.json`)

Every setting has a built-in default in [`config.js`](../src/voice/config.js). Override only what
differs on your machine in `<data>/config.json`: top-level booleans (`avatar`, `voice`, `bubble`,
`progress`, `control`) control feature switches, and all engine/synthesis keys below live inside
the `tts` object. Paths starting with `~/` expand under your home directory; relative paths
resolve under `src/voice/`.

### 6.1 Key Settings Reference

| Key                                          | Default                                                                                                  | Meaning                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `language`                                   | `"ja"`                                                                                                   | Select Japanese (`"ja"`), English (`"en"`) or Mandarin (`"zh"`) for automatic and manual speech.                                                                                                                                                                                                                                                                                  |
| `english`                                    | unset                                                                                                    | Legacy flag. Only `true` with no `language` setting selects English. Setting a language removes this flag.                                                                                                                                                                                                                                                                        |
| `speech`                                     | `~/.local/bin/speech` (POSIX) / `~/AppData/Local/Programs/speech.cpp/current/speech.exe` (Windows)       | Path to `speech` binary                                                                                                                                                                                                                                                                                                                                                           |
| `engine`                                     | `"auto"`                                                                                                 | `"auto"` (detects `"irodori"` from `model`, else `"drama"`), `"drama"`, or `"irodori"`                                                                                                                                                                                                                                                                                            |
| `device`                                     | `null`                                                                                                   | Optional `speech serve --device` value (`"auto"`, `"gpu"`, `"cpu"`, or a `speech devices` name); `null` omits the flag                                                                                                                                                                                                                                                            |
| `model`                                      | `~/Models/drama-3-japanese/Drama-35B-A3B-Japanese-v3-Q4_K.gguf`                                          | Drama-3 GGUF path, a preset (`echan voice model` lists them, e.g. `"irodori-tts-v5"`), or a `speech models` catalog name (`"irodori-tts-mf"`, `"irodori-tts"`, `"irodori-tts-v5:q4_k"`, `"irodori-tts-mf:q8_0"`, …); a name or file with `v5` runs as Irodori-TTS v5                                                                                                              |
| `voice`                                      | `"echan"`                                                                                                | Registered voice name passed to `speech serve --add-voice` and `/v1/audio/speech`; a built-in name (`"echan"`, `"echan-calm"`) also picks its voice file for the engine (§5.0)                                                                                                                                                                                                    |
| `voiceFile`                                  | `"voices/echan.voice.gguf"` (Drama) / `"voices/echan-irodori.voice.gguf"` (Irodori)                      | Path to the `.voice.gguf` file; when omitted, the `voice` preset's file for the engine (or `echan`'s for a voice of your own). Set, it always wins                                                                                                                                                                                                                                |
| `irodori`                                    | `{ instructions: "", steps: null, speed: null, codecDecoder: null, tagEmoji: { ... }, tagMap: { ... } }` | Irodori-TTS request options: optional `instructions` caption, `steps` override (e.g. `16` on RF `irodori-tts`), `speed`, `codecDecoder` (`original`, `w768-48k`, or `w384-48k`; PDD models only — §6.2), the v4.1 `[tag]` → emoji map `tagEmoji`, and the v5 `[tag]` → English tag map `tagMap` (§6.2, Irodori-TTS). Unmapped tags are stripped so Irodori never reads them aloud |
| `port`                                       | `8199`                                                                                                   | Loopback HTTP port for `speech serve`                                                                                                                                                                                                                                                                                                                                             |
| `maxChars`                                   | `600`                                                                                                    | Maximum shaped characters spoken in `full` / `chunks` modes                                                                                                                                                                                                                                                                                                                       |
| `chunkChars`                                 | `50`                                                                                                     | Maximum characters per synthesis request                                                                                                                                                                                                                                                                                                                                          |
| `packChars`                                  | `45`                                                                                                     | Join consecutive same-tag short sentences up to this length (`0` disables)                                                                                                                                                                                                                                                                                                        |
| `firstChunkChars`                            | `35`                                                                                                     | Cap on the very first chunk so audio starts quickly (`0` disables)                                                                                                                                                                                                                                                                                                                |
| `leadMs`                                     | `400`                                                                                                    | Leading silence before first audio (wakes Bluetooth headsets)                                                                                                                                                                                                                                                                                                                     |
| `gapMs`                                      | `500`                                                                                                    | Silence inserted after each take                                                                                                                                                                                                                                                                                                                                                  |
| `fadeMs`                                     | `12`                                                                                                     | Linear fade-in/out (ms) + outer silence trim on each PCM take (`0` disables)                                                                                                                                                                                                                                                                                                      |
| `synthTimeoutMs`                             | `45000`                                                                                                  | Per-request timeout in ms for `/v1/audio/speech` so a stalled engine never wedges `say.js`                                                                                                                                                                                                                                                                                        |
| `stopTimeoutMs`                              | `15000`                                                                                                  | How long `echan voice off` / `echan off` wait in ms for the engine port to stop answering before exiting non-zero with a Fix line                                                                                                                                                                                                                                                 |
| `verifyTakes`                                | `true`                                                                                                   | Enable duration/speed, Irodori ending, and ASR take verification and retries                                                                                                                                                                                                                                                                                                      |
| `asr`                                        | `"qwen3-asr-0.6b"`                                                                                       | ASR model loaded alongside the TTS model to check takes: `"qwen3-asr-0.6b"`, `"cohere-transcribe-2.0"`, or `null` / `false` (off); set with `echan voice asr` (§6.3)                                                                                                                                                                                                              |
| `asrTimeoutMs`                               | `3000`                                                                                                   | Per-take ASR timeout in ms (timed-out checks fail open)                                                                                                                                                                                                                                                                                                                           |
| `asrMinCoverage`                             | `0.65`                                                                                                   | Minimum normalized character ratio (`heard / expected`) for takes `>= 8` chars                                                                                                                                                                                                                                                                                                    |
| `jev`                                        | `true`                                                                                                   | When `true`, short replies and progress notes use Jev for fast direct speech. When `false`, Jev is disabled and every reply/progress note is rewritten into natural spoken Japanese by `spoken.writer` (`agent` = Haiku on Claude Code, Luna on Codex, the active model on DSH, Helium on `agy`)                                                                                  |
| `speak`                                      | `"summary"`                                                                                              | Long-reply mode (`> spoken.minChars`): `"summary"`, `"chunks"`, or `"full"`                                                                                                                                                                                                                                                                                                       |
| `spoken.writer`                              | `"agent"`                                                                                                | Summarizer backend: `"agent"` (follows harness), `"agy"` (Antigravity CLI `stream-json`), or `"local"` (`llama-server`)                                                                                                                                                                                                                                                           |
| `spoken.byHarness`                           | `{}`                                                                                                     | Summary model or headless writer by source CLI (see below)                                                                                                                                                                                                                                                                                                                        |
| `spoken.minChars` / `maxChars` / `timeoutMs` | `200` / `200` / `20000`                                                                                  | Long-reply threshold, target length, and writer timeout                                                                                                                                                                                                                                                                                                                           |
| `progress` (top-level) / `tts.progress`      | `false` / `{ cooldownMs: 4000, skipWhilePlaying: true, maxChars: 140 }` (English uses 300)               | Top-level `"progress": true` enables opt-in mid-task progress notes (`PostToolUse` / `PostInvocation`) for voice and/or speech bubble; `tts.progress` tunes cooldown, `skipWhilePlaying`, and `maxChars`                                                                                                                                                                          |
| `style.tagger`                               | `"jev"`                                                                                                  | `"jev"`, `"agent"`, `"agy"`, `"local"`, or `"rules"` (`style: null` disables tags)                                                                                                                                                                                                                                                                                                |
| `style.speaker` / `tags` / `rules`           | See `config.js`                                                                                          | Persona description, allowed Drama `[tags]` with `covers`/`not` criteria, and regex fallback rules                                                                                                                                                                                                                                                                                |
| `style.firstWaitMs` / `timeoutMs`            | `1000` / `10000`                                                                                         | Wait budget before request 1 falls back to rules; overall tagger timeout                                                                                                                                                                                                                                                                                                          |
| `tagger.jev`                                 | `{ url: "https://api.typesafe.ai", model: "jev-1.14.0" }`                                                | TypeSafe Jev endpoint (must be `https://`) and model                                                                                                                                                                                                                                                                                                                              |
| `tagger.agy`                                 | `{ bin: "agy", model: "gemini-helium-low" }`                                                             | Antigravity CLI binary and low-tier model (`gemini-helium-low` recommended; `medium` is slower)                                                                                                                                                                                                                                                                                   |
| `tagger.local`                               | `{ url: "http://127.0.0.1:8198", server: "llama-server", model: "~/Models/llm/Qwen3.5-4B-Q4_K_M.gguf" }` | Local OpenAI-compatible server (loopback only)                                                                                                                                                                                                                                                                                                                                    |
| `player`                                     | `null`                                                                                                   | Custom PCM player argv array (`{rate}` replaced), e.g. explicit `ffplay.exe` path                                                                                                                                                                                                                                                                                                 |

#### Summary models by harness

With `tts.spoken.writer` set to `"agent"` (the default), E-chan chooses the writer by the
harness that sent the reply. Claude Code uses Haiku, Codex uses GPT-6 Luna, and Antigravity
uses its configured model (default Helium). Claude Code on DeepSeek (DSCC) uses
DeepSeek V4.1 Flash (`deepseek-flash`). DSH uses the model that produced the message,
including a model selected during the session. A local Qwen session therefore uses its
own provider for summaries without a separate `"local"` configuration.

The hook runs agent summaries and tone tagging in the environment of the CLI that
sent the event. For example, when you start DSH with `npx @deepseek-ai/dsh`, E-chan
uses that installation even if the desktop app or another CLI started playback first.
The selected CLI must be on the hook's `PATH`. This also applies to overrides that
select another harness. E-chan never downloads a missing CLI.
After upgrading, refresh kyoten's copied hook (README), restart any running DSH sessions
and run `node cli/echan.js daemon stop` once to reload the daemon on the next event.

Right-click the avatar or open the tray menu and choose **Summary settings…**.
In **Choose by harness**, find the CLI that produced the reply in **Reply from**.
Leave **Summarize with** on **Automatic** to keep that CLI, or pick another CLI.
Enter a model ID or leave it blank for the displayed default. For example, enter
`luna` on the DSH row to look it up on the reply's provider. Leave the DSH profile
blank to follow the session. A different CLI or profile may send text to another service.
The editor checks the format locally. Model availability is resolved when a reply arrives.

Model IDs are passed to the chosen CLI unchanged, so each CLI's own names and aliases apply.
For Claude Code (and DSCC), `haiku` is an alias: on the Anthropic API it resolves to the
newest Haiku model (currently Haiku 5.5, `claude-haiku-5-5`), while some cloud providers map
the same alias to Haiku 4.5. Enter a full ID such as `claude-haiku-5-5` to pin a version. The
`ANTHROPIC_DEFAULT_HAIKU_MODEL` environment variable can also redirect the alias (DSCC uses
that). Codex passes the value to `codex exec -m` (`luna` means its default `gpt-6-luna`), and
Antigravity passes it as `agy --model`. On DSH, the value must match a model ID from the
session provider (or a unique `-<id>` suffix) and falls back to the session model. See
[Claude Code's model aliases](https://code.claude.com/docs/en/model-config#model-aliases) for
the provider table.

**Reset** clears one override. **Save** applies the selection to new replies.
**Cancel** or Escape discards edits. Selecting a global writer keeps previously saved
per-harness settings for when you switch back. These settings are separate from the
speech synthesis model and speaking voice.

To configure the same settings by hand, merge the entries you want into `config.json`. Keys identify the **source** harness.
A string selects a model on that harness. An object can route the summary to another CLI.

```json
{
  "tts": {
    "spoken": {
      "writer": "agent",
      "byHarness": {
        "dsh": "luna",
        "dscc": "deepseek-flash",
        "codex": { "harness": "claude", "model": "haiku" },
        "claude": { "harness": "dsh", "profile": "headless" }
      }
    }
  }
}
```

- Omit a source to keep its default. Supported sources are `claude`, `dscc`, `codex`,
  `agy` and `dsh`. Claude model IDs can include a trailing `[1m]`. For example, `"dsh": { "harness": "codex", "model": "gpt-6-luna" }` sends DSH
  replies to Codex CLI. This can send local model output to a different service.
- DSCC uses the Claude hook. In kyoten, the hook recognizes `KYOTEN_AGENT=dscc`.
  Outside kyoten, start Claude with the DeepSeek shell settings, including
  `ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic`. The hook starts a private
  writer in that environment for the event. Other sources cannot target DSCC.
  A missing HTTPS endpoint or unavailable writer falls back to the opening sentences.
- Stock DSH's Claude hooks omit the assistant text and transcript. Load the bundled
  Cordis plugin with `node cli/echan.js install --harness dsh --scope global` and restart
  DSH to forward visible text and the generating profile, provider and model
  from live session events. Completed turns produce replies, tool results can produce
  progress, and aborted turns, side chats and subagents are ignored. For a one-off
  launch, put the following in a separate file and run `dsh web --patch /path/to/file.yml`
  with the absolute path to your clone in the file.

  ```yaml
  - insert:
      - id: echan-dsh
        name: /absolute/path/to/echan/hooks/echan/dsh.js
  ```

- A custom Claude bridge that includes the assistant text still works on its own.
  When both sources send the same final text for a session within ten seconds,
  the daemon plays the reply once. If a bridge reply arrives first without model information,
  the daemon waits up to 250 ms for a matching native reply with a model. It then uses that
  reply's profile, provider, model and writer together. After this wait the bridge reply
  proceeds on its own and a late duplicate is suppressed.
  E-chan recognizes `dsh_model` or a bridge reply with an empty `transcript_path`.
  If your bridge supplies neither marker, point it at a separate copy of the hook
  entries with `--harness dsh` in place of `--harness claude`.
- DSH checks the generating provider's model list. Exact IDs take priority. A short
  name such as `luna` matches one unique ID ending in `-luna`. Missing or ambiguous
  names and rejected overrides fall back to the main model on that provider. Model lookup
  and the override share half of the time left after startup, leaving the other half for
  the main model. A failed main request uses the opening sentences of the reply.
- A custom bridge can supply `dsh_model` with `profile`, `provider` and `model`
  alongside `last_assistant_message`. For older bridges, set an explicit DSH
  `profile` to use its saved default. Without either, E-chan reads the opening sentences.
  Another CLI targeting DSH defaults to the `headless` profile.
  E-chan starts a one-shot overlay of the named Web or headless profile with no tools.
  The helper inherits the hook's environment, including `DSH_HOME`. Its profile must be
  available there. Launch-only overlays are not replayed.
- These settings apply to spoken rewrites and long dialogue-box summaries. A per-harness
  choice takes precedence over `style.command` for summaries. Explicit global writers
  `"local"` and `"agy"` keep their existing behavior. Short-reply tagging is configured
  separately. Without a Jev key, automatic short tags use rules for DSCC and DSH.
  Explicit `style.tagger: "agent"` uses DSH's active model for short tags and can
  incur charges. DSCC uses rules for agent tags unless a custom command is configured.
  Set `tts.jev` to `false` to use the writer for all speech, including progress.

### 6.2 Example `config.json` Profiles

A full profile, Windows RTX 5090 with Jev tagging, long-reply summaries by `agy`
(`gemini-helium-low`), and progress notes:

```json
{
  "voice": true,
  "avatar": true,
  "bubble": true,
  "progress": true,
  "tts": {
    "spoken": {
      "writer": "agy"
    },
    "tagger": {
      "agy": {
        "model": "gemini-helium-low"
      }
    }
  }
}
```

Other common changes, each a key or two on top of the defaults:

- **Jev off:** `"jev": false` (no Jev key needed). Every reply and progress note is rewritten by
  the configured writer (Claude Code → Haiku, Codex → Luna, DSH → active model, `agy` → Helium), which says
  file paths and commands as words.
- **Custom voice and persona:** `"voice"` and `"voiceFile"` (§5.4), plus `style.speaker` (the
  persona description) and `style.default` (the default tag, such as `"[優しく]"`).
- **Fully offline:** `"style": { "tagger": "rules" }` with `"speak": "full"`, or the `local`
  tagger and writer when you run `llama-server`.
- **Explicit player:** when `ffplay` is not on the daemon's `PATH`, set `"player"` to an argv
  array, `{rate}` replaced: the full path to `ffplay.exe`, then `-loglevel error -nodisp
-autoexit -f s16le -ar {rate} -ch_layout mono -i -` as separate items.

#### Irodori-TTS (coexists with a local LLM on 24–32 GB GPUs)

Set `"model": "irodori-tts-mf"` (4 steps, fastest, ~2 GB VRAM) or `"irodori-tts"` (RF, higher
quality; `"irodori": { "steps": 16 }` is a good speed/quality balance). `engine` auto-detects
`"irodori"`, `voiceFile` defaults to `voices/echan-irodori.voice.gguf`, Drama `[tags]` are
converted to Irodori inline emoji automatically, and `echan voice import` works without
`--transcript`. Run `echan voice off && echan voice on` after changing models.

**Irodori-TTS v5** (speech.cpp 0.15.0+): `"model": "irodori-tts-v5"` runs 40 steps (the
recommended v5 preset, which reads more accurately than 16 steps), `"irodori-tts-v5-16"` 16 steps
for faster first audio. Measured on an M4 Pro (v4.1 as F16; v5 as Q8_0, ~1.8 GiB), heard CER over
two seeds:

| Preset              | Heard CER     | First audio (p50) | RTFx | Notes                                                        |
| ------------------- | ------------- | ----------------- | ---- | ------------------------------------------------------------ |
| `irodori-tts-mf`    | 4.31% / 2.65% | 0.16 s            | 9.7  | v4.1, fastest; the only setting with first audio under 0.2 s |
| `irodori-tts-16`    | 1.66% / 1.66% | 0.72 s            | 4.6  | v4.1 RF, most accurate here                                  |
| `irodori-tts-v5-16` | 2.82% / 3.65% | 0.86 s            | 4.2  | v5, keeps ahead of playback                                  |
| `irodori-tts-v5`    | 2.82% / 2.49% | 2.03 s            | 2.2  | v5 at 40 steps; long sentences can stall a streaming player  |

**Irodori-TTS v5 PDD** (speech.cpp 0.19.0+): `irodori-tts-v5-pdd4` and `irodori-tts-v5-pdd2` are
DeNA's 4-step and 2-step distillations of v5 (MIT, Q8_0 ~1.8 GiB). They take everything v5 does
(`instructions`, `voice_caption`, tags, continuations) except `steps` and the guidance settings:
the presets leave `irodori.steps` unset, switching to a preset clears any saved `steps`, and
echan refuses `--steps` with a PDD model (as it refuses `--codec-decoder` with any other model).
Their files also carry two distilled codec decoders; `irodori.codecDecoder` (or
`--codec-decoder`) selects `original` (the codec's own decoder), `w768-48k` (the preset default,
which sounds as `original` does), or `w384-48k` (fastest, slightly less natural); `default` clears
it. Switching to another model clears the decoder. Measured on an RTX 5090 (Vulkan, Q8_0,
`echan-calm`, seed 42) with 4.5–5.5 s of audio: `irodori-tts-v5` at 40 steps 0.65–1.9 s (RTFx
3–7); `irodori-tts-v5-pdd4` 0.10–0.15 s (RTFx 36–45), with `w384-48k` 0.08–0.12 s (RTFx 45–57);
`irodori-tts-v5-pdd2` 0.06–0.12 s (RTFx 47–82). `pdd2` is for short texts; its model card notes
slurred words in long continuations.

v5 reads Japanese tags aloud and ignores emoji, so on v5 echan's tags become English tags from
v5's `tags.csv` (all tier 1). `irodori.tagMap` overrides them; a `<name>` value wraps the rest of
that sentence in `<name>` … `</name>`:

| Tag                | v5 tag                                          |
| ------------------ | ----------------------------------------------- |
| `[甘えるように]`   | `[cutesy tone]`                                 |
| `[優しく]`         | `[gentle]`                                      |
| `[からかうように]` | `[playfully teasing]`                           |
| `[呆れたように]`   | `[playfully exasperated]`                       |
| `[囁き]`           | `<whisper>` … `</whisper>` around that sentence |
| `[心配そうに]`     | `[concerned]`                                   |
| `[得意げに]`       | `[playfully smug]`                              |

A whisper closes at the end of its sentence (`。！？!?`), at the next tag, or at the end of the
request: a scoped tag over several sentences delayed v5's first audio from 1.1–2.1 s to 4.0–4.4 s.

Known v5 traits:

- **Cut endings.** v5 sometimes stops while still speaking (18 of 120 measured takes; v4.1 0 of 80),
  and ASR fills the lost ending in from context. `say.js` therefore retries any Irodori take whose
  last 50 ms are within 35 dB of its loudest 50 ms, whether ASR is on or not. Drama takes often end
  while still sounding, so they skip this check.
- **Loudness and noise floor.** v5 output is 3–4 dB quieter than Drama and keeps a constant noise
  floor near −50 dB in silences, with any voice (Drama about −70 dB). echan does not gate or
  level it.

### 6.3 Take Checker (`asr`)

Each take is checked before it plays (§1.3). The ASR stage is selectable:

| `echan voice asr` | `asr` in `config.json`       | Memory   | Measured as a checker (45 good takes, 5 known-bad Drama takes, 18 cut v5 endings)                            |
| ----------------- | ---------------------------- | -------- | ------------------------------------------------------------------------------------------------------------ |
| `qwen`            | `"qwen3-asr-0.6b"` (default) | ~1.1 GiB | Rejected 4/45 good takes, caught 5/5 bad ones, flagged 14/18 cut endings                                     |
| `cohere`          | `"cohere-transcribe-2.0"`    | ~2.5 GiB | Rejected 1/45 good takes, caught 5/5 bad ones, flagged 5/18 cut endings (fills a cut ending in from context) |
| `off`             | `false` (or `null`)          | —        | No ASR model is loaded; takes play as soon as they pass the instant length and Irodori ending checks         |

```bash
node cli/echan.js voice asr          # show the active checker and the choices
node cli/echan.js voice asr cohere   # write "asr" to config.json (reloads a running engine)
node cli/echan.js voice asr off      # speech no longer waits for the check
```

Any other `speech models` name set as `asr` in `config.json` still passes through to
`speech serve`; `echan voice asr` accepts only the choices above, so a typo never stops the engine
from loading.

**Why Cohere Transcribe 2.0 Nano is not offered:** it is the smallest and fastest (0.8 GiB, p50
0.08–0.10 s) and good on read speech, but on emotional speech (JVNV, 1,375 utterances) it writes
9.7% of utterances in hiragana only, its sad-speech CER is 21.9%, and it loops on crying up to its
token limit. As a checker it rejected 2/45 good takes and flagged only 3/18 cut v5 endings, the
fewest.

---

## 7. Daily Usage

Use **Voice language** in the tray or the avatar menu. **Voice model** and **Speaking voice**
follow the selected language. In English and Mandarin they show the fixed speech and manual
whisper routes. Changing the language keeps your Japanese selections.

| Language | Speech                   | Manual whisper        |
| -------- | ------------------------ | --------------------- |
| English  | KittenTTS 2 · Sweet Soft | Drama 3 · Night Train |
| Mandarin | VoxCPM2 · Sugar          | VoxCPM2 · Air         |

In Japanese, **Voice model** lists downloaded presets. **Speaking voice** offers the built-in
voices and compatible `.voice.gguf` files in `src/voice/voices/` and `<data>/models/voices/`.
The same controls are available from a terminal.

```bash
node cli/echan.js voice on                                     # switch on and start speech serve
node cli/echan.js voice on --model irodori-tts-v5              # switch model & start/reload
node cli/echan.js voice model                                  # list presets & active model
node cli/echan.js voice model irodori-tts-v5-pdd4              # v5 PDD 4-step (~1.8 GiB, speech.cpp 0.19.0+)
node cli/echan.js voice model --codec-decoder w384-48k         # fastest PDD decoder on the current model
node cli/echan.js voice model irodori-tts-mf:q8_0              # any `speech models` name or a .gguf path
node cli/echan.js voice voice echan-calm                       # switch voice (lists them without a name)
node cli/echan.js voice voice myvoice                          # your own myvoice.voice.gguf (models/voices/ or voices/)
node cli/echan.js voice asr cohere                             # switch checker: qwen | cohere | off
node cli/echan.js voice status                                 # engine state, active voice, tagger
node cli/echan.js voice test "おじさん、聞こえてる？"           # synthesize & play a line
node cli/echan.js voice import clip.wav --transcript "…" --use # import into models/voices/ and activate
node cli/echan.js voice make                                   # generate 6 synthetic voice candidates
node cli/echan.js voice make --pick 4                          # build a voice file from candidate 4
node cli/echan.js voice stop                                   # stop current playback immediately
node cli/echan.js voice off                                    # switch off: stop playback + engine (frees VRAM)
```

Catalog models (Irodori, the ASR checkers) download on the first engine start that uses them;
Drama is a manual download (§2.3). A model switch with the engine running restarts it, so speech
pauses for a few seconds.

### Full control mode (ASMR, readings, manual lines)

Automatic mode lets the tagger choose each line's voice tag, so it fits daily work rather than
scripts where every line should be whispered or delivered a certain way. Full control mode pauses
the hook-driven path and lets the agent drive voice, bubble, and avatar cue line by line:

```bash
node cli/echan.js control on                                    # hooks stop speaking/summarizing
node cli/echan.js say "[囁き]しーっ……お耳元でお話ししてあげるね。" --wait
node cli/echan.js say "[囁き]ねえ、聞こえてる？" --cue pat       # override the tag's cue
node cli/echan.js control off                                   # back to automatic mode
```

- While `control` is on, the daemon ignores `stop`, `post_tool`, `pre_tool`, and `approval`
  events (and the hook skips delivery): no automatic replies, summaries, progress notes,
  dialogue box, or avatar hook cues — nothing overlaps a manual line.
- `say` skips the tagger and summary. Only a **configured voice tag** at the start
  (`[囁き]`, `[優しく]`, `[甘えるように]`, …) repeats on every sentence and selects a cue.
  On Irodori-TTS v5, `irodori.tagMap` turns `[囁き]` into a `<whisper>` scope per sentence,
  including stops inside quotes. Other engine tags stay where written, even at the start.
  For example, `[soft breathy giggle]ねえ。聞こえる？` requests one giggle. Repeat a delivery
  tag explicitly if the next sentence needs it too.
- Irodori-TTS v5 supports [free-form and scoped tags](https://github.com/Aratako/Irodori-TTS/blob/main/docs/inference.md#tags).
  The [examples](https://github.com/Aratako/Irodori-TTS/blob/main/docs/tag_examples.md) show
  lowercase English free-form delivery and sound tags (`[gentle, breathy]`, `[soft inhalation]`,
  `[soft breathy giggle]`, `[pause]`) and the seven scoped tags (`<soft>`, `<whisper>`, `<slow>`,
  `<fast>`, `<forceful>`, `<emphasis>`, `<stress>`), re-balanced per sentence so a scope may
  wrap the line.
- [Drama-3-Japanese](https://huggingface.co/Aratako/Drama-3-Japanese) accepts its
  [Japanese tags](https://huggingface.co/Aratako/Drama-3-Japanese/blob/main/TAG_LIST.md)
  at the start or inside a line, e.g. `[驚いて]本当に？[明るく]それは楽しみだね。`
  Unknown leading tags are rejected. Inline tags pass through, so stick to the list.
  Irodori-TTS v4.1 maps configured voice tags to emoji and drops other tags.
  Manual lines keep countdowns and non-Japanese sentences that automatic replies filter out.
  Markup cleanup and secret redaction still apply.
- When a sentence's audio starts, the spoken words appear in the dialogue box without tags.
  A configured leading voice tag triggers its cue from
  `motions.json` `tags` (`[囁き]` → `whisper`). `--cue <name>` replaces that cue,
  `--cue none` plays none. Inline tags never change the cue. The chat reply itself is the plain
  text without the tag.
- `--wait` blocks until playback ends and fails on cancellation, no audio, or a player error.
  Use it on each line to play a script in order. A new `say` interrupts the current line.
  `echan voice stop` stops it. `say` needs `control` and `voice` on, and starts the
  daemon and engine itself when they are down. With the avatar on, it waits up to five seconds
  for the app before falling back to the player. Stopping playback also cancels queued lines.
  `echan off` also clears `control`.

The [`asmr` skill](../skills/asmr/SKILL.md) walks an agent through a whole script session with
these commands: the tag rules for Irodori-TTS v5 and Drama-3-Japanese, the `say --wait` loop, cue
overrides, and turning control off at the end.

---

## 8. Troubleshooting

To run the tests (mocked engines and players; a stub speech.cpp in e2e), see the README's
[Development](../README.md#development) section.

### Check logs

Runtime diagnostics (retries, ASR mismatches, player/HTTP errors) are appended to
`src/voice/state/voice.log`. What the daemon did with each hook event (speaking, skipped and why,
engine starts) is in `daemon.log` in the data folder (`node cli/echan.js daemon status`).

### Common issues

- **Engine does not start or runs out of VRAM:** Verify `speech devices` lists your GPU (`Vulkan0`
  on Windows, `Metal` on macOS). Drama `Q4_K` + `qwen3-asr-0.6b` uses ~24.5 GiB VRAM; setting
  `"asr": null` saves ~0.84 GiB. Run `echan voice off` when finished.
- **`ffplay` not found right after `winget install`:** see the README's Windows notes, or set
  `"player"` explicitly in `config.json` (§6.2).
- **Jev shows `jev has no key` after setting `TYPESAFE_API_KEY` on Windows:** Environment changes
  only apply to new terminals/processes. Restart your terminal and agent CLI, then re-check
  `node cli/echan.js voice status`.
- **Imported sample voice sounds noisy or unstable:** Check that the clip is 8–15 s, has no BGM or
  reverb, and that `--transcript` matches every spoken word (including particles). For soft/whisper
  samples, retry `echan voice import` with `--keep-loudness`.
- **Latency with `agy` summarizer:** `agy` CLI cold start is ~4 s on Windows, so low-tier
  summaries take ~9.8 s total (`medium` ~13.8 s). Keep `"tagger": "jev"` (~0.3 s) for short
  replies and use `agy` only for long-reply summaries.
- **No sound in `agy` after `echan install --harness agy`:** Start a new `agy` session (or resume
  with `agy -c`) so Antigravity loads the updated `.agents/hooks.json`, and verify
  `echan voice status` reports `engine: up`.
- **`engine: up` but no sound, and progress notes stay silent:** the engine may answer
  `GET /v1/models` while `/v1/audio/speech` hangs (seen with an engine started before a folder
  move, whose `server.pid` was lost so `echan voice off` could not stop it). Each request now
  aborts after `synthTimeoutMs`. `echan voice off` waits up to `stopTimeoutMs` (15 s) for the
  port to stop answering and exits non-zero with a Fix line if it still answers; to recover,
  stop the old `speech` process, then run `node cli/echan.js voice on` from your own terminal.
- **The engine dies right after `echan voice on` from an agent:** some agent tool runners kill child
  processes when the command ends. Start the engine from your own terminal.
- **Memory still looks used after `echan voice off`:** check that no `speech` process is left. If none
  is, Windows is only keeping the model file in its standby cache, which is freed as soon as
  another program needs it.
- **File names and commands are skipped mid-sentence:** `toSpeech()` drops paths and commands on
  the fast path. Set `"jev": false` to have the configured writer say them as words.

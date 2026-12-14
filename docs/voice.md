# `kyoten-voice` — Japanese Speech Stop-Hook Plugin for kyoten

Speak the coding agent's final Japanese reply aloud using local
[Drama-3-Japanese](https://huggingface.co/Aratako/Drama-3-Japanese) (`Q4_K` GGUF) or
[Irodori-TTS](https://huggingface.co/Aratako/Irodori-TTS-v4.1-Small) (`irodori-tts-mf` /
`irodori-tts` / `irodori-tts-large`, MIT, ~2 GB VRAM) on
[`speech.cpp`](https://github.com/nyosegawa/speech.cpp), with automatic emotion-tag selection,
2-stage ASR take verification, overlap-free interruption, custom user sample-voice import,
long-reply summarization, optional mid-task progress notes, and an optional full LLM rewrite
mode (`"jev": false`) that turns file paths and commands into natural spoken words.

Supports **Claude Code** (including `dscc`), **Codex**, **DeepSeek Harness (`dsh`)**, and **Antigravity CLI (`agy`)** on
**macOS (Apple Silicon / Metal)** and **Windows 11 (Vulkan, e.g. RTX 5090)**.

---

## 1. Architecture & Design Logic

### 1.1 End-to-End Pipeline

```mermaid
flowchart TD
    A["Stop hook (final reply)"] --> B["hook.js (<= 150 ms, fail-open)"]
    A2["PostToolUse / PostInvocation (optional progress: true)"] --> B2["Dedup step/uuid + cooldown + skip-while-playing"]
    B2 -- "New progress note" --> E2["toSpeech() <= 140ch (+ raw note when jev: false)"] --> F
    B --> C{"Engine up & >= 20% Japanese?"}
    C -- No --> Z["Exit silently (no audio)"]
    C -- Yes --> D["Read reply: last_assistant_message or transcript_full.jsonl"]
    D --> E["toSpeech(): drop code, paths, tables, URLs, secrets"]
    E --> F["Spawn detached say.js with temp job JSON"]

    F --> G["Claim state/generation + stop previous say.js & ffplay"]
    G --> H{"shouldUseSpoken(): jev: false, or (long final reply & speak != full)?"}

    H -- "No (jev: true, short reply / progress)" --> I["pickTags(): Jev (~0.3s) -> agent / agy / local -> rules fallback"]
    I --> J["packPart() AFTER tagging: pack <= 45ch, chunk <= 50ch, first <= 35ch"]

    H -- "Yes" --> K["spokenParts(): rewrite into tagged lines (Haiku / Luna / Hydrogen / local)"]
    K --> L["parseSpoken() + packPart() (first <= 35ch)"]

    J --> M["Per chunk: POST /v1/audio/speech (Drama-3-Japanese + voice.gguf)"]
    L --> M

    M --> N{"2-stage QA: looksCut() + Qwen3-ASR heardAll()?"}
    N -- Pass --> Q["polishPcm(): trim outer silence (30 ms margin) + 12 ms edge fade"]
    N -- "Fail & retries left" --> O{"Multi-sentence chunk?"}
    O -- Yes --> P["Split sentence-by-sentence, keeping tag"] --> M
    O -- No --> R["Retry with random seed (max 2 retries, score every take)"] --> M
    N -- "Retries exhausted" --> S["Pick highest-scoring take (never blindly play a cut take)"] --> Q

    Q --> T["Stream to single ffplay stdin (400 ms lead, 500 ms gap, 500 ms drain)"]
```

### 1.2 Overlap-Free Interruption (Generation Fencing)

```mermaid
sequenceDiagram
    participant H as hook.js (new reply)
    participant S2 as say.js (new, gen-2)
    participant G as state/generation & say.pid
    participant S1 as say.js (old, gen-1)
    participant P1 as ffplay (old)

    H->>S2: spawn detached (new reply)
    S2->>G: claimGeneration("gen-2")
    S2->>G: stopRecorded() (1 batched CIM query on Windows)
    S2-->>P1: kill old ffplay (if still ours)
    S2-->>S1: kill old say.js (if still ours)
    Note over S1: Even if S1 was still summarizing or synthesizing<br/>before spawning ffplay, its next isCurrentGeneration()<br/>check sees "gen-2" != "gen-1" and exits immediately.
    S2->>S2: tag / summarize -> synthesize -> spawn new ffplay
```

### 1.3 Key Design Decisions & Measurements

| Area                                  | Design decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Why                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Engine lifecycle**                  | Manual `voice.js on` / `off` (or `kyoten plugin run kyoten-voice on` / `off`); the Stop hook never auto-starts the engine. Each synthesis request aborts after `synthTimeoutMs` (45 s).                                                                                                                                                                                                                                                                                                                                              | `speech serve` with Drama `Q4_K` + `qwen3-asr-0.6b` holds ~21–24.5 GiB RAM/VRAM. Ready in ~6–7.7 s once warm; RTX 5090 runs at RTF 0.28–0.34 (streaming TTFA 93–104 ms). The timeout keeps a stalled engine from wedging `say.js` (and `say.pid`, which would mute every later progress note).                                    |
| **Text shaping (`speech.js`)**        | Drops fenced code, tables, box-drawing trees, HTML, URLs, file paths, and secrets; keeps short inline identifiers; turns `♡` between kana/kanji into `。`; removes counter spaces (`5 通り` → `5通り`) while keeping spaces around Latin words; upper-cases vowel-less acronyms (`pnpm` → `PNPM`).                                                                                                                                                                                                                                   | Drama-3-Japanese drops numbers before spaced counters, mumbles underscored identifiers, and runs sentences together when `♡` is stripped without punctuation. Replies under 20% Japanese (`MIN_JAPANESE_SHARE = 0.2`) are skipped so English replies or pre-language-guard replies stay silent.                                   |
| **Tag first, pack second (`say.js`)** | Run `pickTags()` on individual sentences first, then `packPart()` consecutive same-tag sentences (`packChars: 45`, `chunkChars: 50`, `firstChunkChars: 35`).                                                                                                                                                                                                                                                                                                                                                                         | Packing _before_ tagging merged different emotions into one take and collapsed short replies to 1 item (skipping Jev/agent tagging). Keeping chunks `<= 50` chars sharply reduces Drama early-EOS / dropped words, and capping chunk 1 at `<= 35` chars cuts time-to-first-audio while later chunks synthesize in the background. |
| **Style taggers (`tag.js`)**          | Default: **TypeSafe Jev** (`jev-1.14.0`, ~0.3 s, 39/40 on structured `covers`/`not` criteria). Fallbacks: headless **agent** (Claude Haiku / Codex Luna / Antigravity `gemini-4-hydrogen-low`), **local** (`llama-server` + JSON schema enum), and instant **keyword rules**.                                                                                                                                                                                                                                                        | Request 1 waits at most `firstWaitMs` (1000 ms) so a slow tagger never blocks speech; Jev answers well within that budget. Tags come from a closed allowlist (`style.tags`), so untrusted reply text can never inject arbitrary bracketed prompts.                                                                                |
| **Long replies (`spoken.js`)**        | Replies over `spoken.minChars` (200 chars) are rewritten into 1–5 tagged sentences (`speak: "summary"`): opening, main points / question, and closing remark verbatim when short (`<= 40` chars). With `"jev": false`, every reply and progress note takes this path (progress notes use a 1–2 sentence prompt capped at `progress.maxChars`).                                                                                                                                                                                       | Across 348 real workspace replies, median shaped length was 584 chars and stripping code left grammatical holes. Summarizing keeps spoken feedback concise and natural; the full-rewrite mode also turns file paths and commands (which `toSpeech()` drops) into spoken words.                                                    |
| **2-stage take QA (`say.js`)**        | Stage 1: `looksCut()` checks duration `>= 0.3 s` and mora-weighted speed `<= 9` weighted chars/s (kanji = `1.3`, kana/digits = `1.0`, Latin = `0.5`); on Irodori-TTS, `tailSounding()` also flags a take whose last 50 ms are within 35 dB of its loudest 50 ms. Stage 2: the `asr` model (`qwen3-asr-0.6b` by default, `cohere-transcribe-2.0`, or off — §6.3) checks sentence endings in order (ignoring trailing small kana `っぁぃぅぇぉ` omitted by ASR) **and** normalized character coverage `>= 65%` for takes `>= 8` chars. | Endings catch early-EOS cuts; coverage catches dropped openings and mid-sentence words despite kanji/kana spelling differences. Multi-sentence failures split sentence by sentence; every retry attempt (including the last) is scored so the best take always plays.                                                             |
| **Smooth boundaries (`say.js`)**      | `polishPcm()` trims outer near-silence (preserving a 30 ms margin) and applies a 12 ms linear fade-in/out; `lazyPlayer()` feeds `leadMs` (400 ms) for Bluetooth wake-up, `gapMs` (500 ms) between takes, silence keepalive during retries, and 500 ms end drain.                                                                                                                                                                                                                                                                     | Prevents Bluetooth first-mora clipping, clicks at chunk boundaries, and SDL audio callback stalls when a retry takes longer than the queued buffer.                                                                                                                                                                               |
| **Overlap prevention (`proc.js`)**    | `state/generation` token checked before every synthesis, player spawn, and playback write, plus `voice.js stop`/`off`. On Windows, both PIDs (`ffplay` and `say.js`) are verified in one batched `powershell.exe` CIM call (~213 ms).                                                                                                                                                                                                                                                                                                | Windows `process.kill()` uses `TerminateProcess` without running `SIGTERM` handlers; generation fencing guarantees an older `say.js` can never spawn or feed a second `ffplay`.                                                                                                                                                   |
| **Security & isolation**              | No shell anywhere (`spawn` with argv arrays); loopback-only engine/local URLs; HTTPS-only Jev URL; API key never logged or stored in config; headless agents run from `os.tmpdir()` with tools disabled and `KYOTEN_VOICE_TAGGER=1` + `KYOTEN_MEMORY_EXTRACT=1` to prevent hook recursion or memory pollution.                                                                                                                                                                                                                       | Defense in depth against prompt injection from reply text and accidental secret leakage.                                                                                                                                                                                                                                          |

---

## 2. Prerequisites & Required Models

### 2.1 `speech.cpp` (v0.11.4 or later; v0.15.0 or later for Irodori-TTS v5 and Cohere Transcribe 2.0)

Drama-3 and Irodori-TTS v4.1 run on 0.11.4. The `irodori-tts-v5` presets and the
`cohere-transcribe-2.0` checker need **0.15.0 or later**: update an existing install with
`speech update`.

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

| Model                                                                                                   | Size        | Purpose                                                                                                                                            | Default location / loading                                        |
| ------------------------------------------------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| **Drama-3-Japanese `Q4_K` GGUF**                                                                        | ~22.4 GB    | Most expressive Japanese TTS (`Drama-35B-A3B-Japanese-v3-Q4_K.gguf`, default)                                                                      | `~/Models/drama-3-japanese/` (manual download below)              |
| _Alternative:_ **Irodori-TTS** (`irodori-tts-mf`, `irodori-tts`, `irodori-tts-large`, `irodori-tts-v5`) | ~1.1–3.9 GB | Lightweight MIT Japanese TTS (~2.5–3 GB VRAM; coexists with local LLMs on 24–32 GB GPUs; v5 needs speech.cpp 0.15.0+)                              | Auto-downloaded & cached by `speech serve` on first `voice.js on` |
| **Qwen3-ASR-0.6B** (`qwen3-asr-0.6b`)                                                                   | ~0.84 GB    | Take verification for dropped words / early EOS, and auto-transcription during `voice.js import` (optional: `voice.js asr off` disables it — §6.3) | Auto-downloaded & cached by `speech serve` on first `voice.js on` |
| _Alternative checker:_ **Cohere Transcribe 2.0** (`cohere-transcribe-2.0`)                              | ~2.29 GB    | Take verification with fewer false alarms (`voice.js asr cohere`, speech.cpp 0.15.0+ — §6.3)                                                       | Auto-downloaded & cached by `speech serve` on first `voice.js on` |
| **Voice files** (`voices/echan*.voice.gguf`, `voices/echan*-irodori.voice.gguf`)                        | ~9–225 KB   | Built-in voices `echan` (default) and `echan-calm` for Drama-3 and Irodori-TTS (replaceable with your own sample — see §5)                         | Bundled in `hooks/kyoten-voice/voices/`                           |
| _Optional:_ `Qwen3.5-4B-Q4_K_M.gguf`                                                                    | ~3 GB       | Only if using `"tagger": "local"` or `"spoken.writer": "local"` with `llama-server`                                                                | `~/Models/llm/Qwen3.5-4B-Q4_K_M.gguf`                             |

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

## 3. Install the Plugin

### 3.1 Install via `kyoten plugin` (Claude Code & Codex)

```bash
# From GitHub
kyoten plugin add --url shino369/kyoten-skills --hook kyoten-voice

# Or from a local checkout of kyoten-skills
pnpm plugin add --dir ../kyoten-skills --hook kyoten-voice

# Verify registration
pnpm plugin list --hook
```

Files install into `<kyoten>/plugins/hooks/kyoten-voice/` (git-ignored, preserved across
`kyoten update`). In Codex, run `/hooks` once if you have not yet trusted kyoten's plugin hook
entries.

### 3.2 Optional `PostInvocation` Progress Hook for Antigravity CLI (`agy`)

`kyoten`'s built-in `plugins-stop` and `plugins-post-tool` entries wire `Stop` and `PostToolUse` on
`agy` automatically (just like Claude Code and Codex). If you also want `agy` to speak mid-task
progress notes on `PostInvocation` (`"progress": true` in `config.json`), add a machine-local entry
in `~/.gemini/config/hooks.json` (**do not** add a second `Stop` entry there if your kyoten already
wires `plugins-stop` in `.agents/hooks.json`, or replies will be spoken twice):

```json
{
  "kyoten-voice": {
    "PostInvocation": [
      {
        "type": "command",
        "command": "node C:/Users/<you>/Documents/Github/kyoten/plugins/hooks/kyoten-voice/hook.js --agy",
        "timeout": 10
      }
    ]
  }
}
```

Use the POSIX path (`~/Documents/GitHub/kyoten/plugins/hooks/kyoten-voice/hook.js`) on macOS/Linux.
`--agy` reads Antigravity's native hook payload (`transcriptPath`, `terminationReason`,
`hookEventName`), writes `{}` to stdout (never interfering with tool permissions), and deduplicates
progress notes by `step_index` in `state/progress.json`. Start a new `agy` session (or `agy -c`)
for `hooks.json` changes to take effect. To hear mid-task progress notes, also set
`"progress": true` in `plugins/hooks/kyoten-voice/config.json`.

---

## 4. API Key Setup (TypeSafe Jev Tagger)

The default style tagger is **TypeSafe Jev** (`jev-1.14.0`, ~0.3 s per call, best accuracy on
short replies). Without a key, the plugin falls back automatically to the headless agent tagger
(or keyword rules if that fails). Never commit, log, or echo the key.

> **No key, or want file paths and commands spoken as words?** Set `"jev": false` in
> `config.json`. Jev is then never called, and every reply and progress note is rewritten by the
> harness's low-tier model (Claude Code → Haiku, Codex → Luna, `agy` → `gemini-4-hydrogen-low`).
> Slower (an LLM call per reply: ~1–3 s for Haiku/Luna, ~4–10 s for `agy` on Windows), but
> `utils/plugins/hooks.js に cli を足すよ` is spoken as 「プラグインのファイルに cli を足すね」
> instead of a sentence with a hole in it. See §6.2 A2.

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
node plugins/hooks/kyoten-voice/voice.js status
# Expect: tagger: jev (key found)
```

---

## 5. Choosing or Importing Your Own Voice

`kyoten-voice` supports **four ways** to pick the speaking voice:

| Option                                               | Best for                                                                    | What you need                                                                           |
| ---------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **1. Built-in voice** (`echan`, `echan-calm`)        | Zero setup                                                                  | Nothing — works out of the box; switch with `voice.js voice <name>` (§5.0)              |
| **2. Your own sample recording** (`voice.js import`) | Cloning a custom voice clip (`.wav`, `.mp3`, `.m4a`, `.flac`, `.ogg`, etc.) | An 8–15 s clean Japanese audio clip + its transcript (or auto-ASR)                      |
| **3. AI-designed voice from text** (`voice.js make`) | Designing a brand-new synthetic voice from a Japanese caption               | Running engine (`voice.js on`) + `make.caption` / `make.line` in `config.json`          |
| **4. Existing `.voice.gguf` file**                   | Sharing a voice across macOS & Windows                                      | Copy the 13 KB `.voice.gguf` file (compatible with any Drama 3 model sharing the codec) |

### 5.0 Built-in Voices (`voice.js voice`)

A built-in voice name picks the voice file that matches the engine: Drama-3 has its own codec,
while Irodori-TTS v4.1 and v5 share one, so one Irodori file serves both.

| Voice             | Drama-3 file                   | Irodori-TTS file                       | How it was made                                                                                                                                                                                                            |
| ----------------- | ------------------------------ | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `echan` (default) | `voices/echan.voice.gguf`      | `voices/echan-irodori.voice.gguf`      | The original E-chan voice                                                                                                                                                                                                  |
| `echan-calm`      | `voices/echan-calm.voice.gguf` | `voices/echan-calm-irodori.voice.gguf` | Calmer and lower (pitch median 260–305 Hz). Designed on Drama-3 from a caption, then a voice file from one 9.9 s take; the Irodori file is 8 Drama takes of that voice (70 s), likeness 0.82–0.84 to the Drama voice on v5 |

```bash
node plugins/hooks/kyoten-voice/voice.js voice              # list the voices, * marks the active one
node plugins/hooks/kyoten-voice/voice.js voice echan-calm   # write "voice" to config.json (reloads a running engine)
```

`voice.js voice` drops a built-in `voiceFile` from `config.json`. A `voiceFile` of your own always
wins over the voice name; the command says so when one is set.

### 5.1 Preparing a Good Sample Recording (for `voice.js import`)

The quality of the reference clip directly controls voice stability, pronunciation, and style:

- **Length:** **8 to 15 seconds** of continuous speech (2–3 natural sentences). Under 5 s weakens
  timbre consistency; over 25 s slows down the first request's KV prefill without improving quality.
- **Audio cleanliness:** Dry voice with **no background music, no heavy reverb, and minimal room
  noise**. Trim long dead air from the start and end.
- **Format:** 16-bit mono 44.1 kHz `.wav` works directly. Other formats (`.mp3`, `.m4a`, `.flac`,
  `.ogg`, stereo, 48 kHz) are **automatically converted via `ffmpeg`** by `voice.js import`.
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

### 5.2 Importing Your Sample Voice (`voice.js import`)

`voice.js import` encodes your recording on CPU (99 dB SNR, official encoder precision) — it can
run safely even while `speech serve` is active on the GPU.

#### Step 1 — Run `voice.js import`

- **With an explicit transcript (most accurate):**
  ```bash
  node plugins/hooks/kyoten-voice/voice.js import ./samples/myvoice.wav \
    --transcript "おはよう、おじさん。今日もいっしょにがんばろうね。わからないことがあったら、いつでも聞いてね。" \
    --name myvoice \
    --use
  ```
- **From a UTF-8 text file (recommended on Windows for long Japanese transcripts):**
  ```powershell
  # Save exact transcript as UTF-8 (no BOM) in transcript.txt, then:
  node plugins/hooks/kyoten-voice/voice.js import .\samples\myvoice.m4a `
    --transcript-file .\samples\transcript.txt `
    --name myvoice `
    --use
  ```
- **Auto-transcribe with the running engine (`qwen3-asr-0.6b`):**
  If `voice.js on` is running and you omit `--transcript`, `voice.js import` sends the WAV to
  `/v1/audio/transcriptions`, prints `auto-transcribed: ...`, and builds the voice file:
  ```bash
  node plugins/hooks/kyoten-voice/voice.js import ./samples/myvoice.mp3 --name myvoice --use
  ```
  > Check the printed `auto-transcribed:` line carefully. If ASR misheard a word, re-run with
  > `--transcript "<corrected text>"` for best quality.
- **Keep whispered / soft sample dynamics:**
  ```bash
  node plugins/hooks/kyoten-voice/voice.js import ./samples/whisper.wav \
    --transcript-file ./samples/whisper.txt \
    --name whisper \
    --keep-loudness \
    --use
  ```

What `--use` does: merges `"voice": "<name>"` and `"voiceFile": "voices/<name>.voice.gguf"` into
`plugins/hooks/kyoten-voice/config.json` without overwriting your other settings. Omit `--use` if
you only want to generate the `.voice.gguf` file and switch manually later.

#### Step 2 — Reload the engine and test

```bash
node plugins/hooks/kyoten-voice/voice.js off
node plugins/hooks/kyoten-voice/voice.js on
node plugins/hooks/kyoten-voice/voice.js status
node plugins/hooks/kyoten-voice/voice.js test "こんにちは、新しい声でちゃんと聞こえてる？"
```

### 5.3 Designing a New Synthetic Voice (`voice.js make`)

1. Edit `make.caption` (Japanese voice description) and `make.line` (a neutral 10–15 s line with no
   bracketed tags) in `plugins/hooks/kyoten-voice/config.json`.
2. With the engine on, generate 6 candidate takes (seeds 1–6):
   ```bash
   node plugins/hooks/kyoten-voice/voice.js make
   ```
   On Irodori-TTS v5 the caption goes out as `voice_caption` (v5 reads `instructions` as the way
   of speaking, not the voice); on v4.1 it goes out as `instructions`.
3. Listen to `plugins/hooks/kyoten-voice/voices/candidates/take-1.wav` … `take-6.wav`, then lock
   your favorite:
   ```bash
   node plugins/hooks/kyoten-voice/voice.js make --pick 4
   node plugins/hooks/kyoten-voice/voice.js off && node plugins/hooks/kyoten-voice/voice.js on
   ```

### 5.4 Using an Existing `.voice.gguf` File

Copy your `.voice.gguf` (~13 KB) into `plugins/hooks/kyoten-voice/voices/` and point `config.json`
at it:

```json
{
  "voice": "myvoice",
  "voiceFile": "voices/myvoice.voice.gguf"
}
```

Then run `node plugins/hooks/kyoten-voice/voice.js off` and `on`. Because `.voice.gguf` stores
codec tokens rather than platform-specific tensors, the same file works on both macOS and Windows
with any Drama 3 quantization sharing that codec.

---

## 6. Configuration (`plugins/hooks/kyoten-voice/config.json`)

Every setting has a built-in default in [`config.js`](config.js). Override only what differs on
your machine in `plugins/hooks/kyoten-voice/config.json` (git-ignored). Paths starting with `~/`
expand under your home directory; relative paths resolve under the plugin folder.

### 6.1 Key Settings Reference

| Key                                          | Default                                                                                                  | Meaning                                                                                                                                                                                                                                                                                |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `speech`                                     | `~/.local/bin/speech` (POSIX) / `~/AppData/Local/Programs/speech.cpp/current/speech.exe` (Windows)       | Path to `speech` binary                                                                                                                                                                                                                                                                |
| `engine`                                     | `"auto"`                                                                                                 | `"auto"` (detects `"irodori"` from `model`, else `"drama"`), `"drama"`, or `"irodori"`                                                                                                                                                                                                 |
| `device`                                     | `null`                                                                                                   | Optional `speech serve --device` value (`"auto"`, `"gpu"`, `"cpu"`, or a `speech devices` name); `null` omits the flag                                                                                                                                                                 |
| `model`                                      | `~/Models/drama-3-japanese/Drama-35B-A3B-Japanese-v3-Q4_K.gguf`                                          | Drama-3 GGUF path, a preset (`voice.js model` lists them, e.g. `"irodori-tts-v5"`), or a `speech models` catalog name (`"irodori-tts-mf"`, `"irodori-tts"`, `"irodori-tts-v5:q4_k"`, `"irodori-tts-mf:q8_0"`, …); a name or file with `v5` runs as Irodori-TTS v5                      |
| `voice`                                      | `"echan"`                                                                                                | Registered voice name passed to `speech serve --add-voice` and `/v1/audio/speech`; a built-in name (`"echan"`, `"echan-calm"`) also picks its voice file for the engine (§5.0)                                                                                                         |
| `voiceFile`                                  | `"voices/echan.voice.gguf"` (Drama) / `"voices/echan-irodori.voice.gguf"` (Irodori)                      | Path to the `.voice.gguf` file; when omitted, the `voice` preset's file for the engine (or `echan`'s for a voice of your own). Set, it always wins                                                                                                                                     |
| `irodori`                                    | `{ instructions: "", steps: null, speed: null, tagEmoji: { ... }, tagMap: { ... } }`                     | Irodori-TTS request options: optional `instructions` caption, `steps` override (e.g. `16` on RF `irodori-tts`), `speed`, the v4.1 `[tag]` → emoji map `tagEmoji`, and the v5 `[tag]` → English tag map `tagMap` (§6.2 E). Unmapped tags are stripped so Irodori never reads them aloud |
| `port`                                       | `8199`                                                                                                   | Loopback HTTP port for `speech serve`                                                                                                                                                                                                                                                  |
| `maxChars`                                   | `600`                                                                                                    | Maximum shaped characters spoken in `full` / `chunks` modes                                                                                                                                                                                                                            |
| `chunkChars`                                 | `50`                                                                                                     | Maximum characters per synthesis request                                                                                                                                                                                                                                               |
| `packChars`                                  | `45`                                                                                                     | Join consecutive same-tag short sentences up to this length (`0` disables)                                                                                                                                                                                                             |
| `firstChunkChars`                            | `35`                                                                                                     | Cap on the very first chunk so audio starts quickly (`0` disables)                                                                                                                                                                                                                     |
| `leadMs`                                     | `400`                                                                                                    | Leading silence before first audio (wakes Bluetooth headsets)                                                                                                                                                                                                                          |
| `gapMs`                                      | `500`                                                                                                    | Silence inserted after each take                                                                                                                                                                                                                                                       |
| `fadeMs`                                     | `12`                                                                                                     | Linear fade-in/out (ms) + outer silence trim on each PCM take (`0` disables)                                                                                                                                                                                                           |
| `synthTimeoutMs`                             | `45000`                                                                                                  | Per-request timeout in ms for `/v1/audio/speech` so a stalled engine never wedges `say.js`                                                                                                                                                                                             |
| `verifyTakes`                                | `true`                                                                                                   | Enable duration/speed, Irodori ending, and ASR take verification and retries                                                                                                                                                                                                           |
| `asr`                                        | `"qwen3-asr-0.6b"`                                                                                       | ASR model loaded alongside the TTS model to check takes: `"qwen3-asr-0.6b"`, `"cohere-transcribe-2.0"`, or `null` / `false` (off); set with `voice.js asr` (§6.3)                                                                                                                      |
| `asrTimeoutMs`                               | `3000`                                                                                                   | Per-take ASR timeout in ms (timed-out checks fail open)                                                                                                                                                                                                                                |
| `asrMinCoverage`                             | `0.65`                                                                                                   | Minimum normalized character ratio (`heard / expected`) for takes `>= 8` chars                                                                                                                                                                                                         |
| `jev`                                        | `true`                                                                                                   | When `true`, short replies and progress notes use Jev for fast direct speech. When `false`, Jev is disabled and every reply/progress note is rewritten into natural spoken Japanese by `spoken.writer` (`agent` = Haiku on Claude Code, Luna on Codex, Hydrogen on `agy`)              |
| `speak`                                      | `"summary"`                                                                                              | Long-reply mode (`> spoken.minChars`): `"summary"`, `"chunks"`, or `"full"`                                                                                                                                                                                                            |
| `spoken.writer`                              | `"agent"`                                                                                                | Summarizer backend: `"agent"` (follows harness), `"agy"` (Antigravity CLI `stream-json`), or `"local"` (`llama-server`)                                                                                                                                                                |
| `spoken.minChars` / `maxChars` / `timeoutMs` | `200` / `200` / `20000`                                                                                  | Long-reply threshold, target length, and writer timeout                                                                                                                                                                                                                                |
| `progress`                                   | `{ enabled: false, cooldownMs: 4000, skipWhilePlaying: true, maxChars: 140 }`                            | Opt-in mid-task progress notes (`PostToolUse` / `PostInvocation`). Set `"progress": true` to enable with defaults; always uses fast direct path (Jev/rules -> Drama, no LLM summary) and yields to final `Stop` replies                                                                |
| `style.tagger`                               | `"jev"`                                                                                                  | `"jev"`, `"agent"`, `"agy"`, `"local"`, or `"rules"` (`style: null` disables tags)                                                                                                                                                                                                     |
| `style.speaker` / `tags` / `rules`           | See `config.js`                                                                                          | Persona description, allowed Drama `[tags]` with `covers`/`not` criteria, and regex fallback rules                                                                                                                                                                                     |
| `style.firstWaitMs` / `timeoutMs`            | `1000` / `10000`                                                                                         | Wait budget before request 1 falls back to rules; overall tagger timeout                                                                                                                                                                                                               |
| `tagger.jev`                                 | `{ url: "https://api.typesafe.ai", model: "jev-1.14.0" }`                                                | TypeSafe Jev endpoint (must be `https://`) and model                                                                                                                                                                                                                                   |
| `tagger.agy`                                 | `{ bin: "agy", model: "gemini-4-hydrogen-low" }`                                                         | Antigravity CLI binary and low-tier model (`gemini-4-hydrogen-low` recommended; `medium` is slower)                                                                                                                                                                                    |
| `tagger.local`                               | `{ url: "http://127.0.0.1:8198", server: "llama-server", model: "~/Models/llm/Qwen3.5-4B-Q4_K_M.gguf" }` | Local OpenAI-compatible server (loopback only)                                                                                                                                                                                                                                         |
| `player`                                     | `null`                                                                                                   | Custom PCM player argv array (`{rate}` replaced), e.g. explicit `ffplay.exe` path                                                                                                                                                                                                      |

### 6.2 Example `config.json` Profiles

#### A. Windows RTX 5090 + Jev tagging + `agy` (`gemini-4-hydrogen-low`) long-reply summaries + progress notes

```json
{
  "progress": true,
  "spoken": {
    "writer": "agy"
  },
  "tagger": {
    "agy": {
      "model": "gemini-4-hydrogen-low"
    }
  }
}
```

#### A2. Jev off — rewrite every reply & progress note with each harness's low-tier LLM

No Jev API key needed; replaces file paths and commands with natural spoken words across all harnesses (`claude` → Haiku, `codex` → Luna, `agy` → Hydrogen):

```json
{
  "jev": false,
  "progress": true
}
```

#### B. Custom voice + persona tags

```json
{
  "voice": "myvoice",
  "voiceFile": "voices/myvoice.voice.gguf",
  "style": {
    "speaker": "A calm, warm Japanese assistant helping the user with coding.",
    "default": "[優しく]"
  }
}
```

#### C. Fully offline (no Jev key, no external agent calls)

```json
{
  "style": {
    "tagger": "rules"
  },
  "speak": "full"
}
```

_(Or set `"style": { "tagger": "local" }` and `"spoken": { "writer": "local" }` if you run
`llama-server`.)_

#### D. Explicit `ffplay` path (if `ffplay` is not yet on the running session's `PATH`)

```json
{
  "player": [
    "C:/Users/<you>/AppData/Local/Microsoft/WinGet/Packages/Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe/ffmpeg-9.1-full_build/bin/ffplay.exe",
    "-loglevel",
    "error",
    "-nodisp",
    "-autoexit",
    "-f",
    "s16le",
    "-ar",
    "{rate}",
    "-ch_layout",
    "mono",
    "-i",
    "-"
  ]
}
```

#### E. Lightweight Irodori-TTS (coexists with a local LLM on 24–32 GB GPUs)

Switch `model` to `"irodori-tts-mf"` (4 steps, fastest, ~2 GB VRAM) or `"irodori-tts"` (RF, higher quality; set `"steps": 16` for a good speed/quality balance). `engine` auto-detects `"irodori"`, `voiceFile` defaults to `voices/echan-irodori.voice.gguf`, Drama `[tags]` are converted to Irodori inline emoji automatically, and `voice.js import` works without `--transcript`:

```json
{
  "model": "irodori-tts-mf",
  "irodori": {
    "steps": null,
    "instructions": ""
  }
}
```

_(For higher-quality RF Irodori-TTS, use `"model": "irodori-tts"` with `"irodori": { "steps": 16 }`. Run `voice.js off && voice.js on` after changing models.)_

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

v5 reads Japanese tags aloud and ignores emoji, so on v5 the plugin's tags become English tags from
v5's `tags.csv` (all tier 1). `irodori.tagMap` overrides them; a `<name>` value wraps the rest of
that sentence in `<name>` … `</name>`:

| Plugin tag         | v5 tag                                          |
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
  floor near −50 dB in silences, with any voice (Drama about −70 dB). The plugin does not gate or
  level it.

### 6.3 Take Checker (`asr`)

Each take is checked before it plays (§1.3). The ASR stage is selectable:

| `voice.js asr` | `asr` in `config.json`       | Memory   | Measured as a checker (45 good takes, 5 known-bad Drama takes, 18 cut v5 endings)                            |
| -------------- | ---------------------------- | -------- | ------------------------------------------------------------------------------------------------------------ |
| `qwen`         | `"qwen3-asr-0.6b"` (default) | ~1.1 GiB | Rejected 4/45 good takes, caught 5/5 bad ones, flagged 14/18 cut endings                                     |
| `cohere`       | `"cohere-transcribe-2.0"`    | ~2.5 GiB | Rejected 1/45 good takes, caught 5/5 bad ones, flagged 5/18 cut endings (fills a cut ending in from context) |
| `off`          | `false` (or `null`)          | —        | No ASR model is loaded; takes play as soon as they pass the instant length and Irodori ending checks         |

```bash
node plugins/hooks/kyoten-voice/voice.js asr          # show the active checker and the choices
node plugins/hooks/kyoten-voice/voice.js asr cohere   # write "asr" to config.json (reloads a running engine)
node plugins/hooks/kyoten-voice/voice.js asr off      # speech no longer waits for the check
```

Any other `speech models` name set as `asr` in `config.json` still passes through to
`speech serve`; `voice.js asr` accepts only the choices above, so a typo never stops the engine
from loading.

**Why Cohere Transcribe 2.0 Nano is not offered:** it is the smallest and fastest (0.8 GiB, p50
0.08–0.10 s) and good on read speech, but on emotional speech (JVNV, 1,375 utterances) it writes
9.7% of utterances in hiragana only, its sad-speech CER is 21.9%, and it loops on crying up to its
token limit. As a checker it rejected 2/45 good takes and flagged only 3/18 cut v5 endings, the
fewest.

---

## 7. Daily Usage

With `kyoten plugin run` (works from any directory; `pnpm plugin run kyoten-voice …` inside the workspace):

```bash
kyoten plugin run kyoten-voice on                                     # start speech serve with configured model
kyoten plugin run kyoten-voice on --model irodori-tts-40              # switch to Irodori RF (40 steps) & start/reload
kyoten plugin run kyoten-voice on --model irodori-tts-16              # switch to Irodori RF (16 steps) & start/reload
kyoten plugin run kyoten-voice on --model irodori-tts-mf              # switch to Irodori MF (4 steps) & start/reload
kyoten plugin run kyoten-voice on --model irodori-tts-v5              # switch to Irodori v5 (40 steps, speech.cpp 0.15.0+)
kyoten plugin run kyoten-voice on --model drama-3-ja                  # switch back to Drama-3-Japanese & start/reload
kyoten plugin run kyoten-voice --model irodori-tts-40                 # update config.json (reloads if already running)
kyoten plugin run kyoten-voice model                                  # list presets & active model
kyoten plugin run kyoten-voice voice echan-calm                       # switch voice (lists them without a name)
kyoten plugin run kyoten-voice asr cohere                             # switch checker: qwen | cohere | off
kyoten plugin run kyoten-voice status                                 # engine state, active voice, tagger
kyoten plugin run kyoten-voice test "おじさん、聞こえてる？"           # synthesize & play a line
kyoten plugin run kyoten-voice off                                    # stop playback + engine (frees VRAM)
```

Or run `voice.js` directly:

```bash
node plugins/hooks/kyoten-voice/voice.js on                           # start speech serve (~24 GB VRAM/RAM)
node plugins/hooks/kyoten-voice/voice.js status                       # engine state, active voice, tagger
node plugins/hooks/kyoten-voice/voice.js test "おじさん、聞こえてる？"  # synthesize & play a line
node plugins/hooks/kyoten-voice/voice.js test --harness agy "…"       # test with a specific harness route
node plugins/hooks/kyoten-voice/voice.js import clip.wav --transcript "…" --use  # import sample voice
node plugins/hooks/kyoten-voice/voice.js make                         # generate 6 synthetic voice candidates
node plugins/hooks/kyoten-voice/voice.js make --pick 4                # build voice file from candidate 4
node plugins/hooks/kyoten-voice/voice.js stop                         # stop current playback immediately
node plugins/hooks/kyoten-voice/voice.js off                          # stop playback + engine (frees VRAM)
```

---

## 8. Testing & Troubleshooting

### Run the plugin unit tests (inside `kyoten`)

```bash
pnpm exec vitest run --config plugins/hooks/kyoten-voice/vitest.config.js
```

All tests use mocked engines/players and pass on both macOS and Windows.

### Check logs

Runtime diagnostics (retries, ASR mismatches, player/HTTP errors) are appended to
`plugins/hooks/kyoten-voice/state/voice.log`. Hook dispatcher errors appear in
`logs/<YYYYMMDD>/plugins.jsonl`.

### Common issues

- **Engine does not start or runs out of VRAM:** Verify `speech devices` lists your GPU (`Vulkan0`
  on Windows, `Metal` on macOS). Drama `Q4_K` + `qwen3-asr-0.6b` uses ~24.5 GiB VRAM; setting
  `"asr": null` saves ~0.84 GiB. Run `voice.js off` when finished.
- **`ffplay` not found right after `winget install`:** Open a new terminal so `PATH` refreshes, or
  set `"player"` explicitly in `config.json`.
- **Jev shows `jev has no key` after setting `TYPESAFE_API_KEY` on Windows:** Environment changes
  only apply to new terminals/processes. Restart your terminal and agent CLI, then re-check
  `node plugins/hooks/kyoten-voice/voice.js status`.
- **Imported sample voice sounds noisy or unstable:** Check that the clip is 8–15 s, has no BGM or
  reverb, and that `--transcript` matches every spoken word (including particles). For soft/whisper
  samples, retry `voice.js import` with `--keep-loudness`.
- **Latency with `agy` summarizer:** `agy` CLI cold start is ~4 s on Windows, so
  `gemini-4-hydrogen-low` takes ~9.8 s total (`medium` ~13.8 s). Keep `"tagger": "jev"` (~0.3 s)
  for short replies and use `agy` (`gemini-4-hydrogen-low`) only for long-reply summaries.
- **No sound in `agy` after adding `~/.gemini/config/hooks.json`:** Start a new `agy` session (or
  resume with `agy -c`) so Antigravity loads the updated `hooks.json`, and verify `voice.js status`
  reports `engine: up`.
- **`engine: up` but no sound, and progress notes stay silent:** the engine may answer
  `GET /v1/models` while `/v1/audio/speech` hangs (seen with an engine started before a plugin
  rename, whose `server.pid` was lost so `voice.js off` could not stop it). Each request now
  aborts after `synthTimeoutMs`; to recover, stop the old `speech` process, then run
  `kyoten plugin run kyoten-voice on` from your own terminal.
- **The engine dies right after `voice.js on` from an agent:** some agent tool runners kill child
  processes when the command ends. Start the engine from your own terminal.
- **Memory still looks used after `voice.js off`:** check that no `speech` process is left. If none
  is, Windows is only keeping the model file in its standby cache, which is freed as soon as
  another program needs it.
- **File names and commands are skipped mid-sentence:** `toSpeech()` drops paths and commands on
  the fast path. Set `"jev": false` to have the harness's low-tier model say them as words.

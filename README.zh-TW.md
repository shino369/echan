# echan

[English](README.md) · [日本語](README.ja.md) · **繁體中文**

專為程式開發代理程式（`Claude Code`、`Codex`、`agy`、`dsh` 與 [kyoten](https://github.com/shino369/kyoten)）打造的 E-chan 語音與 Live2D 桌面角色。語音功能會透過 Drama-3-Japanese 或 Irodori-TTS 在本機朗讀代理程式的回覆。桌面角色會以透明、永遠置頂的 Live2D 視窗常駐在桌面上，支援母音對嘴、對話框，並會隨著代理程式的作業做出反應。語音與桌面角色可各自獨立開關。

[快速開始](#quick-start) · [語音與桌面角色](#voice-and-avatar) · [控制方式](#control) · [代理程式 CLI](#agent-clis) · [匯入自訂模型](#bring-your-own-model-and-voice)

<p align="center">
  <img src="docs/preview.webp" width="480" alt="E-chan 站在終端機旁，畫面中的代理程式剛修好失敗的測試；她朝終端機微微前傾、握拳舉起雙手，得意地眨著單眼，對話框寫著「おじさん、テスト全部通ったよ♡ えらいでしょ？」">
</p>

E-chan 和 Emma（GPTちゃん、白竜のエマ）的模型可從官方發布頁面另行下載，僅供個人在自己的裝置上作非商業用途（詳見 [LICENSE](LICENSE)）。你也可以匯入自己透過 [live2d-from-image](https://github.com/shino369/live2d-from-image) 匯出的模型。

設計文件：[docs/design.md](docs/design.md) · 桌面角色內部架構：[docs/avatar.md](docs/avatar.md) · 語音內部架構：[docs/voice.md](docs/voice.md)。

## 示範

https://github.com/user-attachments/assets/6e03bd7e-e33c-4885-ba8d-2cfbea1d484d

## 主要特色

- **透明且永遠置頂的 Live2D 桌面角色** — 支援母音對嘴、定時顯示的對話框、透明區域點擊穿透、拖曳／縮放／系統匣操作，並在代理程式執行工具或完成回合時自動做出反應。
- **本機日文語音** — 由 [speech.cpp](https://github.com/nyosegawa/speech.cpp)（[docs/voice.md](docs/voice.md)）驅動，支援 Drama-3-Japanese 或 Irodori-TTS 模型權重、角色語氣標籤，以及口語化日文改寫。
- **雙層式代理程式控制** — 提供簡短的動作提示（cue）名稱（`echan cue teasing`、`echan state outfit=pop`），讓小型模型也能穩定操作；同時支援直接控制任意綁定參數、表情、動作片段或時間軸。
- **四種獨立運作模式** — 可自由切換「語音＋桌面角色」、僅語音、僅桌面角色，或全部關閉。
- **僅限本機的 IPC 通訊** — 使用依使用者隔離的 Unix socket（權限 0600）或 Windows 具名管線（named pipe），並以個別使用者的 `auth.token` 權杖進行驗證。不開啟 TCP 連接埠，也不依賴雲端託管服務。
- **自訂模型與語音** — 可用 `echan fetch` 安裝 E-chan v2.3 和 Emma，或改用任意 [live2d-from-image](https://github.com/shino369/live2d-from-image) 的 WebGL 匯出檔與自訂參考音訊。

## 系統需求

- Node.js 24 以上版本與 pnpm 12（`corepack enable`）
- macOS 或 Windows 11（Linux 理論上可運作，但尚未測試；若 umask 為 0002，每次執行 `git pull` 後請重新執行 `echan setup`，因為 hook 會拒絕群組具寫入權限的儲存庫檔案）
- 語音引擎：[speech.cpp](https://github.com/nyosegawa/speech.cpp)，搭配 Drama-3-Japanese 或 Irodori-TTS 模型權重（引擎可用 `echan voice install` 安裝，詳見 [docs/voice.md](docs/voice.md)）
- `ffplay`（ffmpeg），用於未開啟桌面角色時播放語音

<a id="quick-start"></a>

## 快速開始

```bash
git clone https://github.com/shino369/echan.git && cd echan
pnpm install
node cli/echan.js fetch          # install missing models (E-chan v2.3 and Emma)
node cli/echan.js voice install  # speech.cpp engine via its official installer (skip if installed)
node cli/echan.js setup          # checks each requirement, with Fix lines if anything is missing
node cli/echan.js avatar on      # show the selected avatar (and/or: voice on)
node cli/echan.js install        # hooks and skills for Claude Code, Codex, agy
```

`fetch` 會安裝 E-chan（`model-v2.3`）和 Emma（`v0.3.9`），並略過已安裝的模型。下載後會依 [assets.json](assets.json) 核對檔案大小與 SHA-256 雜湊值。現有的模型資料夾和目前選用的模型都會維持不變。

要切換到 Emma，請執行 `node cli/echan.js model Emma`，或從系統匣選擇 **Model → Emma**。Emma 的預設服裝是 **lily**，可在 **Outfit** 選單中換成 **nightfall** 或 **nidone**。**Follow cursor** 開關可控制 Emma 的視線是否跟著游標移動，預設為開啟。

若只想安裝其中一個模型，請使用 `fetch --model emma` 或 `fetch --model echan`。省略 `--model` 時，`--file` 和 `--force` 只適用於 E-chan。

`voice install` 會下載 speech.cpp 的官方安裝程式（`install.ps1` 或 `install.sh`）並執行；`--version X.Y.Z` 可指定要安裝的發布版本，`--no-modify-path` 則不會更動 `PATH`。Irodori 的模型權重會在首次執行 `voice on` 時下載；Drama-3 則需手動下載（詳見 [docs/voice.md](docs/voice.md)）。

<a id="bring-your-own-model-and-voice"></a>

## 指令列表

`node cli/echan.js help` 會列出所有指令，`node cli/echan.js voice help` 會列出語音引擎的指令。[docs/cli.md](docs/cli.md) 收錄了兩者，內容由這些說明自動產生（`pnpm docs:cli`）。在 kyoten 工作區中，請以 `pnpm plugin run echan <command>` 執行。

## 匯入自訂模型與語音

你可以不執行 `fetch`，改為匯入任意 [live2d-from-image](https://github.com/shino369/live2d-from-image) 產生的單檔 WebGL 預覽器，或標準的 Live2D Cubism 模型套件（`.model3.json` + `.moc3`，v1–v6）：

```bash
node cli/echan.js import <path/to/Model.html> --model3 <path/to/layout.model3.json>
node cli/echan.js import <Cubism 模型資料夾 | path/to/model.model3.json>
```

`import` 會將執行階段、綁定模型與 `rig.json` 寫入資料夾 `models/avatars/<name>/`（macOS 為 `~/Library/Application Support/echan/models/avatars/`，Windows 為 `%APPDATA%\echan\models\avatars\`；未指定 `--name <name>` 時名稱由來源決定），在 `config.json` 中選用它並重新載入執行中的應用程式。`--model3` 用於指定預覽器動作片段的名稱；`--out <dir>` 則直接寫入指定資料夾而不變更目前選擇。`fetch` 會將 E-chan 安裝到 `<data>/model/`，將 Emma 安裝到 `<data>/models/avatars/Emma/`。

可從系統匣的 **Model** 選單或 `node cli/echan.js model <name>` 切換模型（只執行 `model` 會列出已安裝模型與目前使用中的模型）。系統匣的 **Import** 選單可透過作業系統的檔案選擇對話框匯入模型資料夾、預覽器 HTML 或語音樣本；**Open models folder** 則開啟 `models/`（內含 `avatars/` 與 `voices/`），可手動新增或刪除資料夾。

Cubism 套件（含貼圖與選用的動作、表情、物理、姿勢、使用者資料；參照檔案需位於模型資料夾內）會在匯入時轉換為 PSD2Live 的 P2LRT 格式，支援參數、變形器、混合形狀、繪製順序、遮罩、膠合、物理、片段、表情、姿勢、點擊區域與貼圖，並由 echan 內附的 MIT PSD2Live 執行階段（`src/tools/cubism/runtime/`）播放，因此不需要預覽器 HTML。Cubism 5 的 moc3 v6 離屏繪製群組尚未對應。若該資料夾中沒有模型專屬的 `motions.json`，系統會自動套用最小動作組（待機動作加上每個表情各一組動作提示）。

你也可以透過 `node cli/echan.js voice import <audio>`（或系統匣的 **Import → Voice sample…**；Drama-3 需要逐字稿，引擎執行中時會自動轉錄）匯入自訂日語語音樣本，並以 `node cli/echan.js voice voice <name>` 選用。語音檔案會儲存為 `models/voices/<name>.voice.gguf`（也可用 `--out <file>` 指定）。選用日語時，匯入的聲音也會列在系統匣的 **Speaking voice** 選單中。加上 `--use` 會啟用該語音並重新載入執行中的引擎。

<a id="voice-and-avatar"></a>

## 語音與桌面角色

```bash
node cli/echan.js voice on     # speak replies (starts the engine; see: echan voice help)
node cli/echan.js avatar on    # show her on the desktop (starts the app)
node cli/echan.js voice off    # or avatar off; any of the four mixes works
```

| voice | avatar | 回覆呈現方式                                 | 工具呼叫                       |
| ----- | ------ | -------------------------------------------- | ------------------------------ |
| on    | on     | 由角色親自朗讀：同步對嘴、顯示定時對話框     | focus（專注）／worried（擔心） |
| on    | off    | 透過 `ffplay` 播放語音                       | 無                             |
| off   | on     | 顯示一至兩行對話框文字，並搭配對應的動作提示 | focus（專注）／worried（擔心） |
| off   | off    | 無                                           | 無                             |

Hook 會將每個事件交給輕量級背景處理程序（常駐程式 daemon），一次只朗讀一則回覆：當新回覆到來時，會中斷正在播放的內容。若已開啟語音但引擎尚未啟動，常駐程式會先啟動語音引擎（該則回覆會等待模型載入完成；若啟動失敗，則會等待一分鐘後再重試，期間先以對話框顯示內容）。可透過 `node cli/echan.js daemon status` 檢查其狀態。語音設定位於 `src/voice/config.json`（已由 git 忽略），詳見 [docs/voice.md](docs/voice.md)。

當 Claude Code 或 Codex 送出 `PermissionRequest` 時，E-chan 會播放 `approval` 動作提示，並依工具類型朗讀固定短句，不會呼叫模型。Codex 有時會自動審查請求而不顯示提示，因此遇到指令時，E-chan 會說「おじさん、コマンドの許可を確認中だよ」。使用 Claude Code 或 DSH 原生外掛時，她會說「おじさん、コマンドの許可待ちだよ」。agy 沒有核准 hook。只要開啟桌面角色和對話框，即使語音已關閉、引擎正在啟動，或語音合成在播放前失敗，對話框仍會顯示完整的句子。

### 完全控制模式

遇到自動標籤不適合的腳本（輕聲 ASMR、朗讀等）時，可以暫停 hook，逐行自行控制：`echan control on` 會讓常駐程式忽略回覆、進度與桌面角色的 hook 事件，`echan say "[囁き]しーっ……" --wait` 會依原樣以開頭的語音標籤朗讀該行（不做標籤判斷，也不摘要）。去掉標籤的文字會顯示在對話框，並隨語音播放該標籤的動作提示；`--cue <name>` 可覆寫動作提示。行內可使用 Irodori-TTS v5 的英文自由格式標籤與作用域標籤（`[gentle, breathy]`、`[soft inhalation]`、`<soft>…</soft>`），以及 Drama-3-Japanese 的日文行內標籤（`[吐息]` 等）；對話框只會顯示實際朗讀的文字。執行 `echan control off`（或 `echan off`）即可恢復自動模式。逐行進行腳本的流程請見 [asmr 技能](skills/asmr/SKILL.md)，詳見 [docs/voice.md](docs/voice.md)。

### 更新後啟用核准通知的步驟

1. 如果是獨立安裝的 hook，請指定與上次相同的安裝範圍和目標 CLI，再次執行 `node cli/echan.js install`。如果使用 kyoten，請先更新 kyoten，再依照下方說明更新 hook 和技能的複本。在 Codex 中，請以 `/hooks` 將新的 hook 設為信任。如果使用 DSH，請重新啟動 DSH。
2. 在更新後的 echan clone 中執行 `node cli/echan.js daemon stop`。下次觸發事件時，新的常駐程式就會啟動。
3. 如果桌面角色正在執行，請先執行 `node cli/echan.js avatar off`，等桌面角色結束後再執行 `node cli/echan.js avatar on`，以載入新的動作提示。

## 操作方式

- 拖曳角色即可移動位置；將滑鼠移到她上方滾動滾輪可縮放大小（50–400%），視窗會固定以右下角為基準縮放。
- 點擊她的頭可以摸頭，點擊其他部位會讓她害羞，連點兩下則會嚇她一跳。
- 在角色上按右鍵，或點選系統匣／選單列圖示，即可開啟下方的「角色選單」。
- 透明區域的點擊會直接穿透至後方的視窗。
- 位置、大小、服裝與各項開關設定會儲存於資料目錄中的 `state.json`。

### 角色選單

在角色上按右鍵，或點選系統匣／選單列圖示，即可開啟角色選單。

<img src="./docs/images/avatar-menu.png" alt="E-chan 的角色選單" width="260" />

- **Voice**、**Speech bubble**、**Progress notes** — 切換語音、對話框，以及工作中顯示的進度通知。
- **Summary settings…** — 開啟下方所示的摘要模型設定視窗。
- **Model** — 切換角色。**Voice language** 可將朗讀語言設為日語、英語或中文（普通話）。
  開啟語音後，首次選擇英語或中文時，會引導你[完成設定](docs/voice.md#first-use)。
  預設語言仍為日語。只顯示對話框時，無須下載語音模型。
- **Voice model**、**Speaking voice** — 選單內容會隨所選語言變更。選用日語時，可選擇已下載的模型和該模型支援的聲音。選用英語或華語時，選單會顯示一般朗讀和[手動指定的耳語](docs/voice.md#voice-language)各自使用的固定模型和聲音。切換語言後，系統仍會保留日語的模型和聲音設定。
- **Hook reactions**、**Mute**、**Follow cursor**、**Outfit**、**Size** — 調整反應與外觀；**Hide E-chan** 可隱藏視窗。
- **Lock position**、**Always click through**、**Reset position** — 控制視窗位置與操作方式。
- **Import** — 匯入角色模型資料夾、預覽器 HTML 或語音樣本；**Open models folder** 與 **Open data folder** 會開啟對應的資料夾。**Quit E-chan** 則結束程式。

在 **Summary settings…** 中，可以為每個 CLI 選擇 **Automatic**（使用該 CLI 本身的模型），或指定摘要模型與模型 ID，用於對話框與語音的摘要；**Reset** 可還原該列預設值，**Save** 會從下一則回覆開始套用。DSH 也可以指定已儲存的設定檔。預設值、模型 ID 與別名的處理方式請見[各 CLI 的摘要模型](docs/voice.md#summary-models-by-harness)。

<img src="./docs/images/summary-settings.png" alt="Summary settings 視窗" width="560" />

<a id="control"></a>

## 控制方式

```bash
node cli/echan.js cue teasing                 # a predefined cue (echan cues lists them)
node cli/echan.js state outfit=pop arms=up    # persistent props
node cli/echan.js params ParamAngleX=15 --fade 0.3 --hold 3
```

執行 `node cli/echan.js help` 可列出所有指令；[skills/echan/SKILL.md](skills/echan/SKILL.md) 是提供給代理程式的動作提示、狀態與直接控制指南，[skills/asmr/SKILL.md](skills/asmr/SKILL.md) 說明逐行的 ASMR 與朗讀腳本流程，[docs/avatar.md](docs/avatar.md) 則記錄了通訊協定。結束代碼（exit code）如下：`0` 表示完成、`1` 表示拒絕或失敗（會附帶列出有效值的 `Fix:` 行）、`2` 表示用法錯誤、`3` 表示應用程式未執行。

動作提示、視線方向、狀態、語音標籤與 hook 對應關係都定義在 [motions.json](motions.json) 中。代理程式透過 `{"op":"define",…,"save":true}` 自訂的動作提示，會儲存於資料目錄中的 `motions.user.json`。

應用程式與常駐程式僅監聽依使用者隔離的 Unix socket（權限 0600），在 Windows 上則使用依使用者隔離的具名管線，並透過資料目錄中的個別使用者 `auth.token` 權杖進行驗證。不開啟任何 TCP 連接埠。

<a id="agent-clis"></a>

## 代理程式 CLI

```bash
node cli/echan.js install                 # asks: global (every project) or this project
node cli/echan.js install --harness claude,codex --scope global
node cli/echan.js uninstall --scope global
```

| CLI         | 全域                                          | 專案                                                          |
| ----------- | --------------------------------------------- | ------------------------------------------------------------- |
| Claude Code | `~/.claude/settings.json`、`~/.claude/skills` | `.claude/settings.local.json`、`.claude/skills`               |
| Codex       | `$CODEX_HOME/hooks.json`、`skills`            | `.codex/hooks.json`、`.agents/skills`（以 `/hooks` 設為信任） |
| agy         | 尚未提供                                      | `.agents/hooks.json`、`.agents/skills`                        |
| dsh         | `$DSH_HOME/cordis.patch.yml`                  | 使用[啟動時的覆寫設定](docs/voice.md)                         |

如果 `$DSH_HOME`（預設為 `~/.dsh`）目錄已存在，在全域範圍執行 `install` 或 `uninstall` 時，系統會自動將 DSH 納入處理範圍。在專案範圍執行時，系統會略過 DSH。若要在首次啟動 DSH 前註冊原生外掛，或只為 DSH 安裝外掛，請執行 `node cli/echan.js install --harness dsh --scope global`。重新啟動 DSH 後，所有設定檔都會載入此外掛。無須使用 Claude hooks 或自行建置客製版 DSH。若要移除外掛，請執行 `node cli/echan.js uninstall --harness dsh --scope global`。

`install` 在修改任何檔案前都會先建立備份（`<file>.echan-backup-<time>`），遇到無效的 JSON 檔案會保持原樣不修改，而 `uninstall` 只會移除 echan 自己的設定項目與技能複本。

安裝的 hook 會從 clone 執行 `hooks/echan/hook.js`，因此在 clone 中執行 `git pull` 與 `pnpm install` 即可更新。技能（`echan` 與 `asmr`）是複本，其中的指令範例會改寫為 `node "<clone>/cli/echan.js"`；若要更新請再次執行 `install`。

在 [kyoten](https://github.com/shino369/kyoten) 工作區（含有 `.kyoten/` 資料夾的目錄）中，請改以 kyoten 外掛的方式加入 echan（見下節）。安裝 shell hook 時，`install` 會先顯示警告，僅在確認或加上 `--yes` 時才會安裝於該處。

桌面角色開啟時，每次提示詞也會附帶提醒代理程式可讓她執行的動作：以單行方式列出目前作用中動作組（優先採用模型專屬的 `motions.json`，否則使用儲存庫預設值）的動作提示名稱與狀態選項、`cue`、`state`、`text` 與 `params` 指令，以及用來查詢這些項目的 `cues` 與 `rig` 指令（在 Claude Code 與 Codex 中為 `UserPromptSubmit`，在 agy 中為每回合首次的 `PreInvocation`）。

## kyoten hook 與技能

```bash
pnpm plugin add --url shino369/echan --hook echan --skill echan asmr   # or --dir <echan>
pnpm plugin run echan setup --clone <dir>   # an existing clone, or where to clone it
pnpm plugin run echan fetch                 # install missing models (E-chan v2.3 and Emma)
pnpm plugin run echan voice on              # and/or avatar on
```

如果使用官方版 DSH，請執行 `pnpm plugin run echan install --harness dsh --scope global`，然後重新啟動 DSH。其他 CLI 的 hook 已由 kyoten 管理，因此透過 kyoten 執行 `install` 時，系統會拒絕安裝這些 hook。提示詞提醒會透過 kyoten 的 `prompt` 外掛事件傳遞，並指示代理程式使用 `pnpm plugin run echan <command>`；Claude Code 與 Codex 的核准提示則使用 `approval` 事件（DSH 的核准提示由上述原生外掛通知）。若 kyoten 版本過舊而尚未支援這些事件，將會拒絕載入 `hook.json`，請先更新 kyoten。

kyoten 會原樣轉送 DSH 橋接程式提供的欄位。若要使用目前工作階段中選取的模型產生摘要，請安裝上述原生外掛。如果舊版橋接程式傳送回覆文字時未附上 `dsh_model`，也可以在 **Summary settings… → DSH → DSH profile** 指定現有的設定檔（例如 `web`）。此時會使用該設定檔儲存的預設模型。若兩者皆未設定，E-chan 會使用回覆開頭的幾句話。

此 hook 採靜默且失敗開放（fail-open）設計，約在 60 ms 內就會返回。技能則會教導代理程式如何透過 `pnpm plugin run echan <command>` 執行桌面角色指令與 ASMR 腳本流程。

外掛只會複製 hook 與技能（`echan` 與 `asmr`）；應用程式、daemon 與語音引擎都從 clone 執行。要更新時，請在 clone 中執行 `git pull` 與 `pnpm install`。若也要更新複製的檔案，請先執行 `pnpm plugin remove --hook echan --skill echan asmr`，再重新執行 `plugin add` 那一行。

## Windows 注意事項

- `pnpm install`、`node cli/echan.js …` 與 `pnpm start` 在 Windows 11 上的用法完全相同。本機端點為依使用者隔離並加上 `auth.token` 前綴的具名管線（應用程式為 `\\.\pipe\echan-<user>-<token-prefix>`，常駐程式為 `\\.\pipe\echan-<user>-<token-prefix>-d`），並使用儲存於 `%APPDATA%\echan\auth.token` 的持有者權杖（bearer token）進行驗證。
- 語音引擎的預設路徑為 `%USERPROFILE%\AppData\Local\Programs\speech.cpp\current\speech.exe`；若要改用其他路徑，請在 `src/voice/config.json` 中設定 `"speech"`。
- 若啟動常駐程式的工作階段中 `PATH` 未包含 `ffplay`，未開啟桌面角色時將無法播放語音；請安裝 ffmpeg（`winget install Gyan.FFmpeg`），開啟新的終端機，再執行 `node cli/echan.js daemon stop`，讓下一次觸發 hook 時重新啟動常駐程式。
- `fetch` 與 `pack-model` 使用 Windows 10 以上版本內建的 `tar` 執行檔。

## 開發

```bash
pnpm check    # format, lint, typecheck, unit tests with coverage (95 % floor), e2e
pnpm test     # unit tests only
pnpm test:e2e # Playwright against Electron; needs an imported model (or ECHAN_E2E_MODEL)
```

[CI](.github/workflows/test.yml) 會在 Linux 與 Windows 上執行型別檢查、ESLint、Prettier，以及覆蓋率門檻為 95% 的單元測試套件。Playwright／Electron 端對端測試（E2E）需要已匯入的模型，請先在本機執行 `node cli/echan.js fetch`（或設定 `ECHAN_E2E_MODEL`）後再執行。

### 發布模型（維護者）

```bash
node cli/echan.js pack-model --model echan --version 2.3 --out /tmp   # pins name, size, SHA-256 in assets.json
gh release create model-v2.3 /tmp/echan-model-2.3.tar.gz -R shino369/echan
node cli/echan.js pack-model --model Emma --version 0.3.9 --out /tmp
```

請將 `emma-model-0.3.9.tar.gz` 附加到應用程式的 `v0.3.9` 發布版本，並提交更新後的 `assets.json`，讓 `fetch` 能驗證這兩個壓縮檔。

## 授權條款

本程式（桌面應用程式、CLI、hook、技能、動作組、測試與文件）採用 MIT 授權條款。E-chan 和 Emma 的模型與插畫、應用程式圖示（`assets/`）、README 預覽圖（`docs/preview.webp`）及示範影片僅供個人在自己的裝置上作非商業用途。shino369 保留這些作品的所有權利，ZipZipPipe 則保留原始角色設計的權利。E-chan 並非 Google 的官方角色。Emma 與 OpenAI 無關，也未獲 OpenAI 認可。隨附的 Yusei Magic 和 LXGW WenKai TC 字型（OFL 1.1）與匯入的 PSD2Live 執行階段（MIT）各自保留其原有授權條款。詳見 [LICENSE](LICENSE)。

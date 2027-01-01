# echan

[English](README.md) · **日本語** · [繁體中文](README.zh-TW.md)

コーディングエージェント（`Claude Code`、`Codex`、`agy`、`dsh`、[kyoten](https://github.com/shino369/kyoten)）向けの、エーちゃんの音声と Live2D デスクトップアバターです。音声機能では Drama-3-Japanese または Irodori-TTS を使ってエージェントの返答をローカルで読み上げます。アバターは、母音に合わせたリップシンク、セリフ枠、エージェントの作業に応じたリアクションを備えた透過・最前面表示の Live2D ウィンドウとしてデスクトップに表示されます。音声とアバターはそれぞれ独立してオン・オフを切り替えられます。

[クイックスタート](#quick-start) · [音声とアバター](#voice-and-avatar) · [制御](#control) · [エージェント CLI](#agent-clis) · [独自のモデルを使う](#bring-your-own-model-and-voice)

<p align="center">
  <img src="docs/preview.webp" width="480" alt="エージェントが失敗していたテストを修正したターミナルの隣で、画面の方に身を乗り出して両拳を上げ、得意げにウインクしながらセリフ枠で「おじさん、テスト全部通ったよ♡ えらいでしょ？」と話すエーちゃん">
</p>

エーちゃんと Emma（GPTちゃん、白竜のエマ）のモデルは公式リリースから別途ダウンロードできます。ご自身の端末での個人・非商用利用に限ります（[LICENSE](LICENSE) を参照）。[live2d-from-image](https://github.com/shino369/live2d-from-image) で書き出した独自のモデルもインポートできます。

設計：[docs/design.md](docs/design.md) · アバターの内部仕様：[docs/avatar.md](docs/avatar.md) · 音声の内部仕様：[docs/voice.md](docs/voice.md)

## デモ

https://github.com/user-attachments/assets/6e03bd7e-e33c-4885-ba8d-2cfbea1d484d

## 主な特徴

- **透過・最前面表示の Live2D アバター** — 母音リップシンク、時間指定のセリフ枠、透明部分のクリック透過、ドラッグ移動・リサイズ・トレイ操作、およびエージェントのツール実行中やターン完了時の自動リアクションを備えています。
- **ローカル日本語音声** — [speech.cpp](https://github.com/nyosegawa/speech.cpp)（[docs/voice.md](docs/voice.md)）上で Drama-3-Japanese または Irodori-TTS のモデル重みを使用し、ペルソナ音声タグや話し言葉への言い換えに対応しています。
- **2 段階のエージェント制御** — 小規模なモデルでも安定して扱える短いキュー名（`echan cue teasing`、`echan state outfit=pop`）に加え、任意のリグパラメーター、表情、クリップ、タイムラインを直接制御できます。
- **4 通りの独立した動作モード** — 音声＋アバター、音声のみ、アバターのみ、両方オフの 4 通りから選べます。
- **ローカル専用の IPC** — ユーザーごとの Unix ソケット（パーミッション 0600）または Windows 名前付きパイプを使用し、ユーザーごとの `auth.token` で認証します。TCP ポートや外部ホスティングサービスは使いません。
- **独自のモデルと音声に対応** — `echan fetch` でエーちゃん v2.3 と Emma を導入できるほか、任意の [live2d-from-image](https://github.com/shino369/live2d-from-image) WebGL 書き出しデータや独自のリファレンス音声を取り込めます。

## 動作要件

- Node.js 24 以上および pnpm 12（`corepack enable`）
- macOS または Windows 11（Linux でも動作する想定ですが未検証です。umask が 0002 の環境では、フックがグループ書き込み可能なクローンファイルを拒否するため、`git pull` のたびに `echan setup` を再実行してください）
- 音声：[speech.cpp](https://github.com/nyosegawa/speech.cpp) および Drama-3-Japanese または Irodori-TTS のモデル重み（エンジンの導入は `echan voice install`、詳細は [docs/voice.md](docs/voice.md)）
- アバターなしで音声のみ再生するための `ffplay`（ffmpeg）

<a id="quick-start"></a>

## クイックスタート

```bash
git clone https://github.com/shino369/echan.git && cd echan
pnpm install
node cli/echan.js fetch          # install missing models (E-chan v2.3 and Emma)
node cli/echan.js voice install  # speech.cpp engine via its official installer (skip if installed)
node cli/echan.js setup          # checks each requirement, with Fix lines if anything is missing
node cli/echan.js avatar on      # show the selected avatar (and/or: voice on)
node cli/echan.js install        # hooks and skills for Claude Code, Codex, agy
```

`fetch` はエーちゃん（`model-v2.3`）と Emma（`v0.3.9`）のうち、未導入のモデルだけをインストールします。ダウンロードしたファイルのサイズと SHA-256 を [assets.json](assets.json) と照合します。既存のモデルフォルダーと現在のモデル選択はそのままです。

Emma に切り替えるには `node cli/echan.js model Emma` を実行するか、トレイの **Model → Emma** を選びます。初期衣装は **lily** です。**Outfit** で **nightfall** や **nidone** に着替えられます。**Follow cursor** で、Emma がカーソルを目で追うかどうかを切り替えられます。初期設定はオンです。

片方だけをインストールするには `fetch --model emma` または `fetch --model echan` を使います。`--model` を省略した場合、`--file` と `--force` はエーちゃんだけが対象です。

`voice install` は speech.cpp の公式インストーラー（`install.ps1` または `install.sh`）をダウンロードして実行します。`--version X.Y.Z` は使用するリリースを指定し、`--no-modify-path` は `PATH` を変更しません。Irodori のモデル重みは初めて `voice on` を実行したときにダウンロードされます。Drama-3 は手動でのダウンロードが必要です（[docs/voice.md](docs/voice.md) を参照）。

<a id="bring-your-own-model-and-voice"></a>

## コマンド一覧

`node cli/echan.js help` ですべてのコマンドを、`node cli/echan.js voice help` で音声エンジンのコマンドを表示します。両方を [docs/cli.md](docs/cli.md) にまとめてあり、このヘルプから生成しています（`pnpm docs:cli`）。kyoten ワークスペースでは `pnpm plugin run echan <command>` として実行します。

## 独自のモデルと音声を使う

`fetch` を実行する代わりに、[live2d-from-image](https://github.com/shino369/live2d-from-image) で作成した任意の単一ファイル WebGL ビューアーや、標準の Live2D Cubism モデルパッケージ（`.model3.json` + `.moc3`、v1〜v6）をインポートできます。

```bash
node cli/echan.js import <path/to/Model.html> --model3 <path/to/layout.model3.json>
node cli/echan.js import <Cubism モデルのフォルダー | path/to/model.model3.json>
```

`import` はランタイム、リグ、`rig.json` をデータフォルダーの `models/avatars/<name>/`（macOS では `~/Library/Application Support/echan/models/avatars/`、Windows では `%APPDATA%\echan\models\avatars\`。名前は `--name <name>` を指定しなければ取り込み元から決まります）に書き出し、`config.json` で選択して起動中のアプリを再読み込みします。`--model3` はビューアーのクリップに名前を付けるためのものです。`--out <dir>` は選択を変えずに直接フォルダーへ書き出します。`fetch` でのインストール先は、エーちゃんが `<data>/model/`、Emma が `<data>/models/avatars/Emma/` です。

モデルの切り替えはトレイの **Model** メニューか `node cli/echan.js model <name>` で行います（`model` だけならインストール済みモデルと現在の選択を一覧表示）。トレイの **Import** メニューではモデルのフォルダー・ビューアー HTML・音声サンプルを OS のファイル選択ダイアログから取り込めます。**Open models folder** は `models/`（`avatars/` と `voices/` を置く場所）を開くので、フォルダーを手で追加・削除もできます。

Cubism パッケージ（テクスチャ、任意のモーション・表情・物理・ポーズ・ユーザーデータ付き。参照ファイルはモデルフォルダー内に置いてください）はインポート時に PSD2Live の P2LRT 形式へ変換されます。パラメータ、デフォーマ、ブレンドシェイプ、描画順、マスク、グルー、物理、クリップ、表情、ポーズ、当たり判定、テクスチャに対応し、echan に同梱した MIT の PSD2Live ランタイム（`src/tools/cubism/runtime/`）で再生するため、ビューアー HTML は不要です。Cubism 5 の moc3 v6 オフスクリーン描画グループは未対応です。モデルフォルダーに独自の `motions.json` がない場合は、最小限のモーションセット（待機モーションと各表情につき 1 つのキュー）が設定されます。

日本語の音声サンプルは `node cli/echan.js voice import <audio>`（またはトレイの **Import → Voice sample…**。Drama-3 はトランスクリプトが必要で、エンジン起動中は自動文字起こし）で取り込み、`node cli/echan.js voice voice <name>` で選択できます。音声ファイルは `models/voices/<name>.voice.gguf` に保存され（`--out <file>` も可）、日本語を選択しているときはトレイの **Speaking voice** メニューにも表示されます。`--use` を付けると有効化して起動中のエンジンを再読み込みします。

<a id="voice-and-avatar"></a>

## 音声とアバター

```bash
node cli/echan.js voice on     # speak replies (starts the engine; see: echan voice help)
node cli/echan.js avatar on    # show her on the desktop (starts the app)
node cli/echan.js voice off    # or avatar off; any of the four mixes works
```

| voice | avatar | 返答時                                                 | ツール呼び出し時 |
| ----- | ------ | ------------------------------------------------------ | ---------------- |
| on    | on     | エーちゃんが読み上げ（リップシンク・時間指定セリフ枠） | focus / worried  |
| on    | off    | `ffplay` で読み上げ                                    | なし             |
| off   | on     | 対応するキュー付きでセリフ枠に 1〜2 行表示             | focus / worried  |
| off   | off    | なし                                                   | なし             |

フックは各イベントを小さなバックグラウンドプロセス（デーモン）に渡し、返答を 1 件ずつ読み上げます。新しい返答が届くと、再生中の音声は停止します。音声がオンの状態でエンジンが停止している場合は、まずエンジンを起動します（その返答はモデルの読み込み完了を待ちます。起動に失敗した場合は 1 分待ってから再試行し、その間はセリフ枠で表示します）。状態の確認には `node cli/echan.js daemon status` を使います。音声設定は `src/voice/config.json`（Git 管理対象外）に保存されます。詳細は [docs/voice.md](docs/voice.md) を参照してください。

Claude Code または Codex が `PermissionRequest` を送信すると、エーちゃんは `approval` のキューを再生し、モデルを呼び出さずにツールの種類に応じた定型文を読み上げます。Codex ではプロンプトを表示せずに自動で審査することもあるため、コマンドの場合は「おじさん、コマンドの許可を確認中だよ」と伝えます。Claude Code と DSH のネイティブプラグインでは「おじさん、コマンドの許可待ちだよ」と伝えます。agy には承認フックがありません。アバターとセリフ枠がオンなら、音声がオフのときも、エンジンの起動中や再生前に音声合成が失敗したときも、セリフ枠に全文が表示されます。

### フルコントロールモード

自動タグ付けが邪魔になる台本（囁き ASMR や朗読など）では、フックを止めて 1 行ずつ自分で操作できます。`echan control on` でデーモンは返答・進捗・アバターのフックイベントを無視するようになり、`echan say "[囁き]しーっ……" --wait` が先頭の音声タグ付きの行をそのまま読み上げます（タグ付けも要約もなし）。タグを除いたテキストがセリフ枠に表示され、音声に合わせてタグのキューが再生されます。`--cue <name>` でキューを上書きできます。行の中では、Irodori-TTS v5 は英語の自由形式タグとスコープ付きタグ（`[gentle, breathy]`、`[soft inhalation]`、`<soft>…</soft>`）、Drama-3-Japanese は日本語のインラインタグ（`[吐息]` など）を使え、セリフ枠には読み上げる言葉だけが表示されます。`echan control off`（または `echan off`）で自動モードに戻ります。台本を 1 行ずつ進める手順は [asmr スキル](skills/asmr/SKILL.md)、詳細は [docs/voice.md](docs/voice.md) を参照してください。

### 更新後に承認通知を有効にする手順

1. フックを直接インストールした場合は、前回と同じ範囲と対象 CLI を指定して `node cli/echan.js install` をもう一度実行してください。kyoten を使う場合は、先に kyoten を更新し、後述の手順でフックとスキルのコピーを更新してください。Codex では `/hooks` で新しいフックの信頼を許可してください。DSH を使っている場合は再起動してください。
2. 更新した echan のクローンで `node cli/echan.js daemon stop` を実行してください。次のイベントで新しいデーモンが起動します。
3. アバターが起動している場合は、`node cli/echan.js avatar off` を実行し、終了を待ってから `node cli/echan.js avatar on` を実行して新しいキューを読み込んでください。

## 使い方

- ドラッグで移動し、アバター上でマウスホイールをスクロールすると拡大・縮小（50〜400 %）できます。ウィンドウの右下角の位置は維持されます。
- 頭をクリックすると撫でられ、それ以外の場所をクリックすると照れ、ダブルクリックすると驚きます。
- アバターを右クリックするか、トレイ／メニューバーアイコンから、下の「アバターメニュー」を開けます。
- 透明部分のクリックは背後のウィンドウに透過します。
- 位置、サイズ、衣装、各種スイッチの状態は、データフォルダー内の `state.json` に保存されます。

### アバターメニュー

アバターを右クリックするか、トレイ／メニューバーアイコンをクリックすると、アバターメニューが開きます。

<img src="./docs/images/avatar-menu.png" alt="エーちゃんのアバターメニュー" width="260" />

- **Voice**・**Speech bubble**・**Progress notes** — 音声、セリフ枠、作業中の進捗通知をオン・オフします。
- **Summary settings…** — 下に示す要約モデルの設定画面を開きます。
- **Model** — アバターを切り替えます。**Voice language** で読み上げ言語を日本語、英語、中国語（普通話）から選べます。
  音声がオンのとき、英語・中国語を初めて選ぶと[セットアップ](docs/voice.md#first-use)を案内します。
  初期設定は日本語です。吹き出しだけなら音声モデルは不要です。
- **Voice model**・**Speaking voice** — 選択した言語に応じてメニューの内容が変わります。日本語では、ダウンロード済みのモデルと、そのモデルに対応する声を選べます。英語と中国語では、通常の読み上げと[手動で指定した囁き](docs/voice.md#voice-language)にそれぞれ使う固定のモデルと声が表示されます。言語を切り替えても、日本語のモデルと声の設定は保持されます。
- **Hook reactions**・**Mute**・**Follow cursor**・**Outfit**・**Size** — リアクションや見た目を調整します。**Hide E-chan** でウィンドウを隠せます。
- **Lock position**・**Always click through**・**Reset position** — ウィンドウの位置と操作を制御します。
- **Import** — アバターモデルのフォルダー、ビューアー HTML、音声サンプルを追加します。**Open models folder** と **Open data folder** で各フォルダーを開きます。**Quit E-chan** で終了します。

**Summary settings…** では、ハーネスごとに **Automatic**（そのハーネス自身のモデル）か、任意のモデルとモデル ID を、セリフ枠と読み上げに使う返信要約用に選べます。**Reset** でその行をデフォルトに戻し、**Save** で新しい返信から反映します。DSH は保存済みプロファイルも指定できます。デフォルトやモデル ID・エイリアスの扱いは [ハーネス別の要約モデル](docs/voice.md#summary-models-by-harness) を参照してください。

<img src="./docs/images/summary-settings.png" alt="Summary settings ウィンドウ" width="560" />

<a id="control"></a>

## 制御

```bash
node cli/echan.js cue teasing                 # a predefined cue (echan cues lists them)
node cli/echan.js state outfit=pop arms=up    # persistent props
node cli/echan.js params ParamAngleX=15 --fade 0.3 --hold 3
```

全コマンドの一覧は `node cli/echan.js help` で確認できます。エージェント向けのキュー・状態・直接制御ガイドは [skills/echan/SKILL.md](skills/echan/SKILL.md)、囁き ASMR や朗読の台本を 1 行ずつ進める手順は [skills/asmr/SKILL.md](skills/asmr/SKILL.md)、プロトコル仕様は [docs/avatar.md](docs/avatar.md) を参照してください。終了コードは `0` が完了、`1` が拒否または失敗（有効な値を示す `Fix:` 行付き）、`2` が使い方エラー、`3` がアプリ未起動です。

キュー、ルック、状態、音声タグ、フックのマッピングは [motions.json](motions.json) に定義されています。エージェントが `{"op":"define",…,"save":true}` で定義したキューは、データフォルダー内の `motions.user.json` に保存されます。

アプリとデーモンは、ユーザーごとの Unix ソケット（パーミッション 0600）、または Windows ではユーザーごとの名前付きパイプでのみ待ち受け、データフォルダー内のユーザーごとの `auth.token` で認証します。TCP ポートは使用しません。

<a id="agent-clis"></a>

## エージェント CLI

```bash
node cli/echan.js install                 # asks: global (every project) or this project
node cli/echan.js install --harness claude,codex --scope global
node cli/echan.js uninstall --scope global
```

| CLI         | グローバル                                    | プロジェクト                                                   |
| ----------- | --------------------------------------------- | -------------------------------------------------------------- |
| Claude Code | `~/.claude/settings.json`、`~/.claude/skills` | `.claude/settings.local.json`、`.claude/skills`                |
| Codex       | `$CODEX_HOME/hooks.json`、`skills`            | `.codex/hooks.json`、`.agents/skills`（`/hooks` で信頼を許可） |
| agy         | 未提供                                        | `.agents/hooks.json`、`.agents/skills`                         |
| dsh         | `$DSH_HOME/cordis.patch.yml`                  | [起動時のオーバーレイ](docs/voice.md)を使用                    |

`$DSH_HOME`（デフォルトは `~/.dsh`）のディレクトリがある場合、グローバルで `install` または `uninstall` を実行すると、DSH も自動的に対象に含まれます。プロジェクト単位では DSH は対象外です。DSH の初回起動前にネイティブプラグインを登録する場合や、DSH だけを対象にする場合は、`node cli/echan.js install --harness dsh --scope global` を実行してください。DSH を再起動すると、すべてのプロファイルでプラグインが読み込まれます。Claude フックやカスタムビルドは不要です。プラグインを削除するには、`node cli/echan.js uninstall --harness dsh --scope global` を実行してください。

`install` が編集するファイルはすべて事前にバックアップされ（`<file>.echan-backup-<time>`）、不正な JSON はそのまま残されます。また、`uninstall` は echan 自身の設定項目とスキルのコピーのみを削除します。

インストールされたフックはクローンの `hooks/echan/hook.js` を実行するため、クローンで `git pull` と `pnpm install` を実行すれば更新されます。スキル（`echan` と `asmr`）はコピーで、コマンド例は `node "<clone>/cli/echan.js"` に書き換えられます。更新するには `install` をもう一度実行してください。

[kyoten](https://github.com/shino369/kyoten) ワークスペース（`.kyoten/` があるフォルダー）では、代わりに kyoten プラグインとして echan を追加してください（後述）。シェルフックをインストールする場合、`install` はまず警告を出し、確認するか `--yes` を指定した場合のみインストールを実行します。

アバターがオンの間は、各プロンプトでもエージェントがエーちゃんにさせられる操作を通知します。現在有効なモーションセット（モデル独自の `motions.json`、なければクローン側のもの）のキュー名と状態オプション、`cue`・`state`・`text`・`params` コマンド、およびそれらを確認する `cues`・`rig` を 1 行で提示します（Claude Code と Codex では `UserPromptSubmit`、agy ではターンの最初の `PreInvocation`）。

## kyoten のフックとスキル

```bash
pnpm plugin add --url shino369/echan --hook echan --skill echan asmr   # or --dir <echan>
pnpm plugin run echan setup --clone <dir>   # an existing clone, or where to clone it
pnpm plugin run echan fetch                 # install missing models (E-chan v2.3 and Emma)
pnpm plugin run echan voice on              # and/or avatar on
```

公式版 DSH を使う場合は、`pnpm plugin run echan install --harness dsh --scope global` を実行し、DSH を再起動してください。ほかの CLI のフックは kyoten が管理しているため、この構成では `install` はそれらのインストールを拒否します。プロンプト時の通知は kyoten の `prompt` プラグインイベント経由で行われ、`pnpm plugin run echan <command>` の形式でコマンドを案内します。Claude Code と Codex の承認プロンプトは `approval` イベントを使います（DSH の承認は上記のネイティブプラグインが通知します）。これらのイベントに対応していない古いバージョンの kyoten では `hook.json` が拒否されるため、先に kyoten を更新してください。

kyoten は DSH ブリッジから受け取ったフィールドをそのまま転送します。現在のセッションで選択したモデルを要約にも使うには、上記のネイティブプラグインをインストールしてください。古いブリッジが返信本文に `dsh_model` を付けずに送信する場合は、**Summary settings… → DSH → DSH profile** に `web` などの既存のプロファイルを指定することもできます。その場合は、プロファイルに保存されたデフォルトのモデルが使われます。どちらも設定しない場合、エーちゃんは返信の冒頭の数文を使います。

フックは静かに動作するフェイルオープン設計で、約 60 ms で終了します。スキルはエージェントにアバター操作コマンドと ASMR 台本の進め方（`pnpm plugin run echan <command>` として実行）を教えます。

プラグインがコピーするのはフックとスキル（`echan` と `asmr`）だけで、アプリ、デーモン、音声エンジンはクローンから動きます。更新するには、クローンで `git pull` と `pnpm install` を実行します。コピーも更新する場合は、`pnpm plugin remove --hook echan --skill echan asmr` の後に `plugin add` の行をもう一度実行してください。

## Windows での注意点

- `pnpm install`、`node cli/echan.js …`、`pnpm start` は Windows 11 でも同じように動作します。ローカルエンドポイントは `auth.token` のプレフィックスでスコープされたユーザーごとの名前付きパイプ（アプリ用が `\\.\pipe\echan-<user>-<token-prefix>`、デーモン用が `\\.\pipe\echan-<user>-<token-prefix>-d`）となり、`%APPDATA%\echan\auth.token` に保存されたベアラートークンで認証します。
- 音声エンジンのデフォルトパスは `%USERPROFILE%\AppData\Local\Programs\speech.cpp\current\speech.exe` です。別のパスを使う場合は `src/voice/config.json` の `"speech"` を設定してください。
- デーモンを起動するセッションの `PATH` に `ffplay` が含まれていないと、アバターなしの音声再生ができません。ffmpeg をインストール（`winget install Gyan.FFmpeg`）したうえで新しいターミナルを開き、`node cli/echan.js daemon stop` を実行して次のフックで再起動させてください。
- `fetch` と `pack-model` は Windows 10 以降に標準搭載されている `tar` バイナリを使用します。

## 開発

```bash
pnpm check    # format, lint, typecheck, unit tests with coverage (95 % floor), e2e
pnpm test     # unit tests only
pnpm test:e2e # Playwright against Electron; needs an imported model (or ECHAN_E2E_MODEL)
```

[CI](.github/workflows/test.yml) では Linux と Windows で型チェック、ESLint、Prettier、およびカバレッジ下限 95 % の単体テストを実行します。Playwright / Electron の E2E テストにはインポート済みのモデルが必要なため、`node cli/echan.js fetch` 実行後（または `ECHAN_E2E_MODEL` 指定時）にローカルで実行します。

### モデルのリリース手順（メンテナー向け）

```bash
node cli/echan.js pack-model --model echan --version 2.3 --out /tmp   # pins name, size, SHA-256 in assets.json
gh release create model-v2.3 /tmp/echan-model-2.3.tar.gz -R shino369/echan
node cli/echan.js pack-model --model Emma --version 0.3.9 --out /tmp
```

`emma-model-0.3.9.tar.gz` をアプリのリリース `v0.3.9` に添付してください。`fetch` が両方のアーカイブを検証できるよう、更新した `assets.json` をコミットしてください。

## ライセンス

プログラム本体（デスクトップアプリ、CLI、フック、スキル、モーションセット、テスト、ドキュメント）は MIT ライセンスです。エーちゃんと Emma のモデルとイラスト、アプリアイコン（`assets/`）、README プレビュー（`docs/preview.webp`）、デモ動画は、ご自身の端末での個人・非商用利用に限ります。これらの作品の権利は shino369 が、キャラクター原案の権利は ZipZipPipe がそれぞれ保有します。エーちゃんは Google の公式キャラクターではありません。Emma は OpenAI とは無関係で、同社の公認を受けていません。同梱の Yusei Magic と LXGW WenKai TC のフォント（OFL 1.1）およびインポートされる PSD2Live ランタイム（MIT）は、それぞれのライセンスに従います。詳細は [LICENSE](LICENSE) を参照してください。

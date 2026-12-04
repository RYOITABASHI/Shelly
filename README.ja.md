<p align="right"><a href="README.md">Read in English</a></p>

<p align="center">
  <img src="docs/images/shelly-logo.png" alt="Shelly" width="120">
</p>

<h1 align="center">Shelly</h1>

<h3 align="center">
  Shelly は、あなたの Android スマホで AI タスクを実行します。何を実行するかは、あなたが承認します。<br>
  <sub>ターミナル作業には、あなたの AI サブスクリプションを使います。別途の有料 LLM API は不要です。</sub><br>
  <sub>スマホの中で動く、オープンソースの AI ターミナル兼エージェント実行環境。PC 不要。Termux 不要。クラウドランナー不要。</sub>
</h3>

<p align="center">
  ChatGPT（Codex）と Claude Code には、あなたのサブスクリプションで接続。API プロバイダーと端末上のモデルも使えます。
</p>

<p align="center">
  <img src="docs/images/demo-spotify.gif" alt="Galaxy Z Fold6 の ChatGPT に「Spotify に 90 年代グランジのプレイリストを保存して」と頼むと、スマホで 1 タップ承認するだけで Spotify が見えない画面で動き、ChatGPT が完了を報告し、ライブラリに Grunge Forever が入っている" width="300">
</p>

<p align="center">
  <sub>「Spotify にグランジのプレイリストを保存して」→ スマホで承認 → Spotify は見えない画面で動く → ChatGPT が「完了」→ 本当に入っている。（早送りあり）</sub><br>
  <sub>アプリ操作のデモです。この種の操作には ClosePaw 連携が必要です（下記の「発展形」参照）。</sub>
</p>

<p align="center">
  Shelly は、作者が Galaxy Z Fold と AI だけで開発や調査を回したくて作りました。AI にスマホを操作させるこの環境そのものが、AI と一緒に、そのスマホの上で作られています。今も作者の日常の道具です。
</p>

<p align="center">
  <b>スマホで最初のコマンドを実行する — 3 ステップ:</b><br>
  ① <a href="https://github.com/RYOITABASHI/Shelly/releases">Releases</a> から APK をインストールして Shelly を開く。ターミナルはすぐ使えます（Android 11 以上では、ターミナルのセットアップ時に「すべてのファイルへのアクセス」を確認し、未許可のときだけ求めます。ターミナルがファイルへ届くためです）。<br>
  ② ターミナルで <code>codex</code> を実行する。サインインしていなければ、Shelly が ChatGPT サインイン用の URL とコードを表示し、その URL を自分のブラウザペインにキューします。キューに失敗した場合は、表示された URL を手動で開けます。API キーは不要です。<br>
  ③ Codex にファイル操作を頼む。一覧、編集、ビルド、調査。実行はスマホの上です。Shelly がエージェントとして実行するステップと、MCP 経由で届く実行・書き込み系の呼び出しは、承認が必要なものが承認ゲートを通ります。承認はスマホで行い、事前承認したステップはタップなしで進み、安全ゲートの拒否は常に有効です。例外がひとつあります。条件を満たすエージェント登録は ChatGPT からも確認できます（この設定は既定で有効です）。確認はすべてまずチャットに記録され、その後、通知が有効な場合はスマホへの通知を試みます（通知が有効でも投稿に失敗する場合があります）。通知が投稿され、エージェントを特定できた場合、その通知はワンタップでの無効化アクションも提示します。<br>
  <sub>ChatGPT アプリから操作したい場合は、<code>shelly codex pair</code> を実行してペアリングしてください（リモート操作は ChatGPT サインインで動き、API キーは使えません）。</sub>
</p>

<p align="center">
  発展形 — 他のアプリの操作（上の動画のような操作）: 公式の ClosePaw は、ClosePaw 自身の確認つきで使えます（結果は返りません）。動画のバックグラウンド実行には ClosePaw の Shelly 用ビルドが必要です（先に公式 ClosePaw をアンインストール）。設定には API キーか OpenAI 互換エンドポイントを使います。アプリ操作は上記のサブスクリプションの約束とは別で、ClosePaw を動かす AI が有料 API を使う場合があります。受け側では、ClosePaw の初期設定の完了、アクセシビリティサービスの有効化、オーバーレイ権限も必要です。信頼済みビルドのバックグラウンド受け口経由で作業を始めるには、ClosePaw の内蔵 adb チャネルがペアリング済みで接続され、ポートが判明していることも必要です（公式ビルドへはアクティビティ経由で引き継ぎます）。Shelly 本体は Shizuku 不要です。アプリ操作は別で、仮想ディスプレイ自体は今も Shizuku 経由のため、Shizuku サーバーのインストールが必要です。現行の ClosePaw ビルドは、Shizuku サーバーが停止したら、そのサーバーを自動で再起動します。
</p>

<p align="center">
  <sub>対応端末: arm64 の Android 7.0 以上（minSdk 24）。APK は約 700 MB あり、初回起動時に同梱ツールを展開するので、その分の空き容量も必要です。<br>
  新機能: <a href="https://github.com/RYOITABASHI/Shelly/releases/tag/v8.4.1">v8.4.1 リリースノート</a> — 連携図を本 README に掲載。アプリの機能は v8.4.0 から変更なし。</sub>
</p>

<p align="center">
  <sub>役に立ちそう・面白いと思ったら、&#11088; を付けてもらえると他の人にも届きやすくなります。</sub>
</p>

<p align="center">
  <a href="https://github.com/RYOITABASHI/Shelly/actions/workflows/build-android.yml"><img alt="Build" src="https://img.shields.io/github/actions/workflow/status/RYOITABASHI/Shelly/build-android.yml?branch=main&style=flat-square&label=android%20build"></a>
  <img alt="License" src="https://img.shields.io/badge/license-GPLv3-blue?style=flat-square">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Android-00D4AA?style=flat-square&logo=android&logoColor=white">
  <img alt="Built with" src="https://img.shields.io/badge/built%20with-Codex-D4A574?style=flat-square">
  <img alt="Expo" src="https://img.shields.io/badge/Expo%2054-000020?style=flat-square&logo=expo&logoColor=white">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white">
  <a href="https://glama.ai/mcp/servers/RYOITABASHI/Shelly"><img alt="Glama MCP server score" src="https://glama.ai/mcp/servers/RYOITABASHI/Shelly/badges/score.svg"></a>
  <a href="https://buymeacoffee.com/ryo1221"><img alt="Buy Me a Coffee" src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-FFDD00?style=flat-square&logo=buymeacoffee&logoColor=black"></a>
</p>

<p align="center">
  <sub>Shelly は自分のアラームで起きて、画面が消えたまま、あなた自身の AI アカウントとローカル LLM、本物のターミナルの上で予約したエージェントを動かすこともできます。下にあるのは、アプリ自身の JNI PTY で動く Codex CLI、APK 同梱の bash / git / Python 3 / Node.js、その隣の API ベースの AI ペインです。</sub><br>
  <sub><em>無人での一連のサイクルは、<b>Galaxy Z Fold6 の実機で最後まで検証済み（N=1）</b>です。詳しくは<a href="#ステータス">ステータス</a>の表をご覧ください。ほかの端末で動かした方は、<code>shelly doctor --report</code> の結果を<a href="https://github.com/RYOITABASHI/Shelly/issues/new?template=device-report.yml">端末レポート</a>に貼ってください。</em></sub>
</p>

<p align="center">
  <img src="docs/images/hero-agent-briefing.png" alt="Case File テーマで Galaxy Z Fold6 を開いた状態の Shelly、2x2 のペイン: ターミナルにはエージェントのブリーフィングの Sources 節（日付付きリンク 3 件）、AI ペインにはエージェントの完了通知と保存済み markdown ファイルを開く Open リンク、Browser ペインには Shelly の GitHub ページ、Markdown ペインには [1][2][3] の出典番号付きでブリーフィングが表示されている" width="800">
</p>

<p align="center">
  <sub>スケジュール済みエージェントが端末上で作ったブリーフィング: Perplexity で調査 &rarr; ローカル LLM で要約 &rarr; すべての項目に出典が付いた markdown ファイル。</sub>
</p>

<p align="center">
  <a href="#動作デモ"><b>デモ</b></a> &nbsp;&middot;&nbsp;
  <a href="#クイックスタート"><b>クイックスタート</b></a> &nbsp;&middot;&nbsp;
  <a href="docs/MANUAL.ja.md"><b>マニュアル</b></a> &nbsp;&middot;&nbsp;
  <a href="#なぜshellyなのか"><b>なぜ Shelly か</b></a> &nbsp;&middot;&nbsp;
  <a href="#機能"><b>機能</b></a> &nbsp;&middot;&nbsp;
  <a href="#アーキテクチャ"><b>アーキテクチャ</b></a> &nbsp;&middot;&nbsp;
  <a href="#リリースの完全性"><b>リリースの完全性</b></a> &nbsp;&middot;&nbsp;
  <a href="#ステータス"><b>ステータス</b></a> &nbsp;&middot;&nbsp;
  <a href="#コントリビューション"><b>コントリビューション</b></a> &nbsp;&middot;&nbsp;
  <a href="#サポート"><b>サポート</b></a>
</p>

<p align="center">
  <img src="docs/images/shelly-hub-ja.png" alt="スマホから頼むと、Codex、Claude Code、API とローカルモデルが、あなたの Android スマホ上の実行ハブ Shelly に接続。本物のターミナル、承認が必要なエージェントのステップと MCP の実行・書き込み系の呼び出しに対する承認ゲート、予約エージェントを備える。成果は端末上のコードとファイルの作業と、発展形としての ClosePaw 経由のアプリ操作。" width="900">
</p>

<p align="center">
  <sub>Shelly がハブです。AI サービスが接続し、コマンドとエージェントの動作はスマホの上で実行され、承認ゲートが、承認が必要なエージェントのステップと MCP の実行・書き込み系の呼び出しの可否を決めます。外部エージェントの接続方法: <a href="#外部エージェントと-mcp">外部エージェントと MCP</a>。</sub>
</p>


<br>

---

## 動作デモ

**スマホ1台で Codex と Claude Code を競わせる ―― 審査は端末内の AI**

https://github.com/user-attachments/assets/f6509457-d845-424e-9d72-436eae06d122

チャットに1行 ――「両方の実装役にネオンのスネークゲームを作らせて比べて」―― と打つと、Codex と Claude Code がそれぞれ別のフォルダで同時に作ります。審査役（端末内のローカル LLM）はエンジン名を伏せた「候補 A / B」として両方のコードを読み、`WINNER:` を返します。MONITOR では2つのステップが同時に REC 中なのが見えます。

<sub>待ち時間は早送り（実装 20 倍、審査 15 倍）。A / B を遊ぶ場面は等速です。</sub>

<br>

**書く AI と見る AI ―― アプリを閉じても最後まで進む**

https://github.com/user-attachments/assets/700e7547-5645-435d-ba93-c5e2e2ce68ca

Codex が実装 → Claude Code がレビューして差し戻し → Codex が修正 → 2回目のレビューで `VERDICT: PASS`。両方の CLI が実行するコマンドはすべて Shelly のゲートを通り、MONITOR で各ステップを追えます。

<sub>字幕付き・早送りあり。</sub>

<br>

**ChatGPT からスマホを動かす ―― Shelly がその橋渡し**

https://github.com/user-attachments/assets/2fe4de3b-1c8f-4171-b61e-a88ddf8664b6

1. ChatGPT アプリ（Codex。`shelly codex pair` で Shelly に接続）で「下北沢の評価の高い古着屋を、Google マップの新しいリストに保存して」と頼むと、ChatGPT がスマホ上で `shelly closepaw --wait "<goal>"` を実行します。
2. Shelly が**あなたに**承認を求めます ―― スマホで 1 回だけ（通知か Shelly のチャット）。ChatGPT 自身がスマホ操作を承認することはできません。
3. Shelly がタスクを [ClosePaw](https://github.com/RYOITABASHI/closepaw/releases) に渡し、ClosePaw が裏の仮想ディスプレイで Google マップを操作します。スマホの前面はあなたのまま（ClosePaw のビューアに実行の様子が映ります。クリップでは 4 倍速）。
4. Shelly が ClosePaw の結果を ChatGPT に返し、Google マップにも本当にリストができています。

<sub>Shelly 用 ClosePaw 変種（Shelly の署名にピン留め）を使用。キャプション付きで、一部を早送りしています。</sub>

<br>

**ChatGPT から毎日動くエージェントを登録 ―― あとはスマホが勝手に働く**

https://github.com/user-attachments/assets/bceec161-e5e3-46f1-bc28-35819f09961a

1. ChatGPT から: `shelly agent add "Every day at 16:27, collect the latest AI research papers from arXiv and Hugging Face, pick 3 notable ones and summarize them. Write the summaries in English."`
2. Shelly で 1 回確認するだけ。
3. 16:27 になると ―― ChatGPT もタップも無しで ―― Shelly が起動し、Perplexity で調べ、出典付きのノートを Obsidian（`20_Literature/AI_Papers/<日付>/`）に保存します。翌日以降も毎日。

<sub>登録から予約時刻までの待ち時間はカットしています（「3 minutes later」）。画面右上の時計は実時刻です。</sub>

<br>

**あなたが作業している間に働くエージェント**

https://github.com/user-attachments/assets/ac89f1a9-fecc-4e58-bb37-b33421e862d2

1. 普通の言葉でエージェントをスケジュール: *「In 3 minutes, first search the web with Perplexity for the top 3 on-device AI news stories. Then summarize them with the local LLM. Finally, write a markdown briefing.」*
2. その間に、ターミナルで Python の `JSONDecodeError`。長押し → **Ask AI** で AI ペインに引用し、端末上のモデル（Qwen3.5-2B）が直し方を説明します。
3. `shelly teach start` → 手で直す → `shelly teach stop` で、その手順が再利用可能なワークフローとして保存されます（`shelly workflow run <name>`）。
4. エージェントが自分で発火 ―― Perplexity → ローカル LLM → markdown（クリップでは 16 倍速）―― し、各ステップの受け渡しを自分のチャットスレッドに書き込みます。
5. ブリーフィングを開く: すべての項目に出典が付き、末尾に `## Sources` の一覧が追加されています。

<sub>キャプション付きで、一部を早送りしています（エージェントの実行部分は 16 倍速）。</sub>

<br>

**自律エージェントを、ホーム画面のウィジェットから登録する ―― アプリを開く必要すらない**

https://github.com/user-attachments/assets/fbda309f-ad12-4a6d-a5b8-96b6ee4d4e57

Scouter ウィジェットの ASK ボックスに `@agent ...` と直接打つ（または話しかける）だけ。AI ペインに直接打ったときとまったく同じ確認フロー ―― 同じパース、同じチャットでの確認（OK と打つだけ。カードの UI はありません）―― に合流し、登録が終わるとスケジュール済みエージェント一覧に次回実行時刻付きで表示されます。

<br>

**その下にあるターミナル: 本物の AI コーディング CLI が Android 上でネイティブに動く**

https://github.com/user-attachments/assets/c87ea206-12f8-4b21-9089-0a373b0e8a2a

Termux なし。proot なし。リモート開発サーバーなし。OpenAI Codex ――本物のフル機能コーディング CLI ―― が、Shelly 自前の JNI PTY ―― 手で開いて操作できるのと同じネイティブターミナル ―― の上で直接起動します。

**Ask AI: エラーを長押しして、端末上の AI に引用する**

<p align="center">
  <img src="docs/images/ask-ai.png" alt="開いた状態の Shelly: 左のターミナルに Python の JSONDecodeError のトレースバック、右の AI ペインに引用されたエラーと、端末上のモデルによる回答（壊れた JSON と修正後の JSON を並べたもの）" width="800">
</p>

ターミナルの出力を選択し、選択メニューの **Ask AI** をタップすると、そのテキストが AI ペインの入力欄に下書きとして引用されます。質問を書き足して送信するまで、何も送られません。ローカルモデルを動かしていれば、エラーはスマホの外に一切出ません。

---

## なぜShellyなのか

いま存在するものの多くは、この課題の一部分しかカバーしていません。ターミナルアプリ（Termux など）はシェルをくれますが、AI は載っていません。AI チャットアプリは賢いアシスタントをくれますが、その下にシェルはなく、ファイルにも触れません。クラウド開発環境（Replit など）は両方くれますが、それは手元の端末から遠く離れた「借り物のコンピュータ」の上の話です。クラウド「エージェント」も同じで、どこか別の場所で、自分のものではないファイルに対して動いています。

Shelly の賭けはこうです。ポケットの中のスマホは、あなたが所有している中で最良のエージェントホストである。常に電源が入っていて、常に一緒にいて、しかもあなたのファイル・アカウント・文脈をすでに抱えている。Shelly はそれを自己完結型のエージェントマシンに変え、さらにそのエージェントを本物のターミナル IDE に接地させます。だから、エージェントが勝手にやったことを、あなたは目で見て、検証して、手で動かし直せます。

**2 つのレイヤー、1 本の信頼の鎖:**

- **エージェント層** — やってほしいことを普通の言葉で言うと、Shelly はスケジュール済みエージェントとして登録します。AlarmManager のアラームで、画面が消えたまま起き、あなた自身のキーとローカルモデルで動き、実行したことを報告します。（[詳細](#自律エージェント) と、それに付随する[ステータス](#ステータス)の注意書き）
- **ターミナル層** — エージェントにできることはすべて、あなたが対話的に使っているのと同じ端末上のシェルとツールチェーンを通ります。アプリ所有のネイティブ PTY、本物の Codex CLI、同梱の bash / git / Python / Node。エージェントは「信じるしかないクラウドサンドボックス」ではなく、トランスクリプトのレベルまで覗ける、あなた自身のマシンです。

### コピペ問題

ターミナルで AI コーディングツール――Codex でも、ほかの AI CLI でも――を動かしているとします。エラーが出る。コピーする。ChatGPT に切り替える。貼り付ける。「何が悪いの？」と聞く。答えを読む。修正をコピーする。戻る。貼り付ける。実行する。

**7 ステップ。毎回です。**

CLI ベースの AI ツールを使っている開発者には見慣れたワークフローでしょう。ターミナルと AI は別々の世界に住んでいて、その間をつなぐコピペのブリッジは*あなた自身*です。

**Shelly はターミナルと AI を横に並べます。AI はターミナルの出力を自動で読みます。**

**「右側のエラーを直して」** と言えば、Shelly がターミナル出力を読み、エラーを説明し、実行可能なコマンドを生成します。**[Run]** をタップすれば、修正はそのままターミナルペインに着地します。

コピーなし。ペーストなし。タブの行き来なし。

**価値は 4 段階あります:**

- **単一ペイン:** Termux 単体より速く、賢く、使いやすいネイティブターミナル。コンテンツブロック、シンタックスハイライト、タップできるエラー付き。
- **分割ペイン:** ターミナルと AI を横並びに。AI がターミナルの表示内容を読み、ワンタップで修正を実行します。コピペのブリッジは不要です。
- **フルレイアウト:** サイドバー + 最大 4 つのライブペイン + エージェントバー、つまりモバイル IDE。ブラウザペインでドキュメントを見て、右側でコードや Markdown をプレビューし、バックグラウンドで API ベースのエージェントを走らせつつ、ターミナルは常に中心に置いておけます。
- **無人運用:** 普通の言葉でスケジュール済みエージェントを登録すれば、スマホがポケットの中にある間も同じ仕組みが動き、実行結果を知らせてくれます。

**折りたたみ端末では、そのフルレイアウトは「理想」ではなく「初期状態」です。** 折りたたんでいるときの Shelly は単一ペインのターミナル。開けば、同じライブシェルがセッションを再起動することなく、サイドバー + 2×2 グリッドの最大 4 ペイン（ターミナル・AI・ブラウザ・プレビュー）に広がります。Shelly は Galaxy Z Fold6 上で毎日開発されているので、開いた状態のレイアウトは後付けではなく設計上のターゲットです。（CLI のストリーミング中に素早く折り曲げ ↔ 展開を繰り返すケースは、いまも[既知の制限](#既知の制限)に挙げてあります。）

---

## Android 固有の注意点

- **APK は約 700 MB あります。** シムではなく本物のツールを同梱しているからです。bash、
  Node.js、Python 3、git、curl、ripgrep、jq、tmux、vim、less、sqlite3、
  make、ssh――加えて OpenAI Codex CLI ランタイムまでが APK の中に入っています。
  Termux もリポジトリサーバーもパッケージマネージャのブートストラップもありません。
  初回起動時に、バイナリをアプリ専用領域へ展開します。
- **全ファイルアクセス権限**を初回起動で要求します。デスクトップのターミナルと同じ感覚で
  `/sdcard` を扱う（`cd /sdcard/Download`、そこのファイルを編集する、など）ために必要です。
  この権限がないと Scoped Storage が書き込みを黙って弾きます。拒否しても構いません――
  Shelly は自分のサンドボックス内では動きますが、`/sdcard` 以下のパスは `Permission denied` になります。
- **LD_PRELOAD + /system/bin/linker64** が、Linux レイアウトのバイナリを Android の bionic 上で
  動かす仕組みです（SELinux はアプリ専用領域の ELF に対する直接の execve を禁止しています）。
  ラッパーが `/bin/X` と `/usr/bin/X` を `/system/bin/X` に書き換え、アプリ同梱の ELF は
  `linker64` 経由に流します。ソースは
  `modules/terminal-emulator/android/src/main/jni/exec-wrapper.c` にあります。
- **設計として Termux 互換ではありません。** Shelly は Termux のパスも prefix 前提も使わず、Termux のインストールも要りません。
  Codex など一部の Android バイナリは CI が Termux のパッケージから取得してアプリに同梱します。すでに Termux を入れていても、Shelly は自前のコピーを
  すべて同梱します。競合はしませんが、共有もしません。

---

## クイックスタート

### インストール

最新の Android APK は [**GitHub Releases**](https://github.com/RYOITABASHI/Shelly/releases) から入手できます。ローリング更新される `android-latest` リリースが最新ビルドの正となり、タグ付きの `vX.Y.Z` リリース APK も同じビルドから切り出されています。正確な `versionCode`・コミット・SHA-256 は [`android-latest/latest.json`](https://github.com/RYOITABASHI/Shelly/releases/download/android-latest/latest.json) で公開しています。

<a href="https://apps.obtainium.imranr.dev/redirect?r=obtainium://add/https://github.com/RYOITABASHI/Shelly"><img alt="Obtainium で入手" src="docs/images/badge_obtainium.png" height="48"></a>

アプリストアのような更新管理を使いたい場合は、[Obtainium](https://github.com/ImranR98/Obtainium) で GitHub から Shelly を入れて、新しいバージョンの通知を受け取れます。スマホでバッジをタップするか、Obtainium に `https://github.com/RYOITABASHI/Shelly` を追加してください。追いかけるのはタグ付きの `vX.Y.Z` リリース（それぞれタグのコミットからビルドした APK を添付）なので、`android-latest` の全ビルドを追うアプリ内更新よりも更新の頻度は少なめです。

一度インストールすれば、あとはアプリ内から自己更新できます。上部バーのクラウドダウンロードボタン、または **Settings → Updates** を開いてください。Shelly は公開されている `android-latest/latest.json` マニフェストを読み、Android の `versionCode` を比較し、Android DownloadManager で `/sdcard/Android/data/dev.shelly.terminal/files/Download/Shelly-android-*.apk` として APK をキューイングし、SHA-256 を検証してから Android のパッケージインストーラを開きます。システム側のダウンロードは、Shelly をバックグラウンドに回しても再起動しても継続します。ダウンロード済みの古い APK は自動で削除されます（v8.2.0 以降）。Play ストア外配布なので、インストールの確認は Android が改めて求めてきます。

リリース APK では Expo OTA を無効にしています。JS・ネイティブ・同梱ツールの変更は新しい APK としてまとめて配布され、インストール済みバイナリとアプリコードのズレが起きないようにしています。

#### 署名鍵のローテーション（2026-10）

v8.0.x までの Shelly ビルドは、誰でも使える公開の React Native / Expo デバッグ鍵で署名されていました。新しいビルドは Shelly の非公開リリース鍵（証明書 SHA-256 `14:76:D9:52:0A:49:BF:8D:A7:A7:67:CB:41:39:18:CC:D5:C5:FC:D7:F6:26:03:76:6A:F6:52:1F:30:DE:21:2D`）で、**APK Signature Scheme v3 の鍵ローテーション**を使って署名しています。APK には旧鍵から新鍵への proof-of-rotation の系譜が入っています。

- **Android 9（API 28）以降 — 何もする必要はありません。** いつもどおりアプリ内アップデータで更新（または [GitHub Releases](https://github.com/RYOITABASHI/Shelly/releases) から APK をインストール）してください。Android が系譜を検証して Shelly をその場で更新し（データ・API キー・ログインはすべて保持）、以後は新しい鍵だけを信頼します。系譜は旧鍵のロールバック権限を取り消すので、公開デバッグ鍵だけで署名された APK がローテーション済みのインストールを更新することはできなくなります。
- **Android 7〜8（API 24〜27）** は鍵ローテーションを理解しません。旧鍵の署名を検証し続けるため、更新はその場でインストールされますが、それらの端末の信頼レベルは旧来の公開鍵のままです。
- **安全策: Settings → Backup & restore。** 大きな更新の前に、`/sdcard/Download/` へ `shelly-backup-<timestamp>.tar`（プロジェクトなどの普通のファイル。秘密情報、シェルや AI CLI の履歴・トランスクリプトは含まない）と `shelly-backup-<timestamp>.shellybak`（設定、API キーなど SecureStore の秘密情報、`~/.shelly` の中身すべて ―― エージェント・ワークフロー・メモリ ――、`~/.codex`・`~/.claude`・`~/.aws` などの AI / クラウド CLI の設定、任意で Codex のログイン。パスフレーズから scrypt で導いた鍵で AES-256-GCM 暗号化）を書き出せます。パスフレーズは控えておいてください。復元できません。`/sdcard/Download` のファイルはストレージ権限を持つ他のアプリから読めます。秘密情報が入るのは暗号化されたファイルだけです。再インストールが必要になった場合（たとえば新しい鍵で署名されているが系譜を持たない APK）は、インストール → Restore → パスフレーズ入力 → Shelly を再起動、の順に行い、そのあと ChatGPT アプリから Codex リモート操作をペアリングし直してください（`shelly codex pair`）。その登録は古いインストールに紐付いているためです。
- アップデータは、署名者がインストール済みの鍵でもピン留めしたリリース鍵でもない APK を拒否します。Shelly 用 ClosePaw ビルドは新しい鍵だけを信頼するので、Shelly のローテーション後に更新してください。

### ソースからビルド

```bash
git clone https://github.com/RYOITABASHI/Shelly.git && cd Shelly
pnpm install && pnpm android
```

**必要なもの:**

- arm64 の Android 端末、Android 7.0 以上（minSdk 24）
- Node.js 22 以上（CI は現在 Node 22 でビルドしています）
- pnpm
- Android NDK 26.1.10909125（またはこの固定 NDK を解決できる Android SDK / Gradle 環境）

Expo Go には対応していません。Shelly はネイティブの Kotlin / C モジュールを使っています。

Termux は不要です。bash、Node.js、Python 3、git、curl、ssh、sqlite3、tmux、vim、less、jq、make、ripgrep を同梱しています。同梱セット以外のツールが必要なら、Termux を Shelly と併用してください。

### 初回起動

初回起動時、Shelly は **全ファイルアクセス**を要求します。`/sdcard/Download` などスマホのどこにあるスクリプトでもターミナルから読めるようにするためです。**許可**をタップすれば準備完了、`source /sdcard/Download/foo.sh` がそのまま動きます。配布は当面 GitHub Releases のみで、Play ストア / F-Droid への申請はこれからの作業です。

### AI の設定

そのあと **Settings → API Keys** を開く（またはターミナルペインで `shelly config` を実行する）と、Gemini・Cerebras・Groq・Perplexity・OpenRouter・OpenAI 互換のローカルサーバーなど、明示的な API プロバイダのキーを貼り付けられます。キーは `expo-secure-store` に保存され、ログには一切書き出されません。

### サインイン

Shelly に同梱している AI CLI は **Codex** です。**Claude Code** は `claude-install` の 1 コマンドで導入できます（[Claude Code](#claude-code) 参照）。Google の **Antigravity** CLI（`agy`）もターミナル用にインストールできます。それ以外はすべて、キーを設定して使う API プロバイダです。

| 対象 | サインイン方法 | 補足 |
|---|---|---|
| **Codex CLI**（ChatGPT サブスクリプション） | `codex` を実行、または `codex-login --open` を直接実行 | APK に同梱。`~/.codex/auth.json` が無い、または無効な場合、`codex` ラッパーが Shelly のデバイスコードログインを開始し、OpenAI のデバイスコードページをアプリ内ブラウザペインで開き、成功したら `~/.codex/auth.json` をパーミッション `0600` で書き込んでから、通常の Codex TUI を起動します。OpenAI API キーは不要で、ChatGPT サブスクリプションに乗ります。 |
| **Claude Code**（`claude-install`） | `claude` を実行してサインイン、または **Settings → Anthropic API Key** を設定 | サインインは `claude` の TUI の中で行います。サインイン URL はタップしたときだけ開きます（Shelly がターミナル出力の URL を勝手に開くことはありません）。エージェントのステップでは、Anthropic API キーがあればそれを使い、無ければ有人実行はサインイン中のサブスクリプション、無人実行は **Settings →「Claude subscription for unattended runs」**（既定 ON）に従います。 |
| **Antigravity**（`agy`） | `agy-install` のあと `agy` | ターミナルの TUI 専用（ダウンロードは SHA-512 で検証）。エージェントやスケジュールから起動することはありません。 |
| **API プロバイダ**（Gemini・Cerebras・Groq・Perplexity・OpenRouter・ローカル） | **Settings → API Keys** または `shelly config` | AI ペイン / `@mention` / `@team` / バックグラウンドエージェント用に、プロバイダごとにキーを貼り付けます（OpenRouter は有人時のみ）。キーは `expo-secure-store` に保存されます。ローカル / OpenAI 互換サーバーはベース URL だけで動きます。 |

> **Codex ログインについて。** REPL 内の `codex /login` は Shelly でのサポート対象パスではありません。素の `codex` を実行して Shelly のラッパーにデバイスコード認証を任せるか、bash から `codex-login --open` を実行してください。

### 同梱の Shelly コマンド

| コマンド | 用途 |
|---|---|
| `codex` | ネイティブターミナル内でフォアグラウンドの Codex TUI を起動。認証が無い場合は、先にデバイスコードログインを開始します。 |
| `codex-login --open` | ChatGPT サブスクリプションのデバイスコード認証を開始し、Shelly のブラウザペインで検証ページを開きます。 |
| `claude-install` | 公式の Claude Code と、必要な glibc ライブラリをダウンロードして検証し、`claude` を使える状態にします（[Claude Code](#claude-code) 参照）。`--channel stable` で遅いチャンネルに、`--agent` でエージェント用のレビュー済みの版も入れます。 |
| `claude` | Claude Code の TUI を起動。未導入なら `claude-install` を案内します。 |
| `agy-install` / `agy` | Google の Antigravity CLI をインストールまたは更新（SHA-512 検証）し、その TUI を起動。ターミナル専用で、エージェントやスケジュールからは起動しません。**Settings → Front agent（起動時の窓口）** で、起動時に最初のターミナルタブで `agy` か `claude` の TUI を開けます。 |
| `shelly-doctor` / `shelly doctor [--report]` | シェル / ネイティブバイナリの有無、同梱 Codex バイナリ、JS ディスパッチャ、ローカル LLM エンドポイント、Codex 認証ファイルの有無をチェック。`shelly doctor` も同じチェックで、`--report` は端末レポートにそのまま貼れる形で出力します。 |
| `shelly-codex-diagnose` | Codex のスモーク / カナリア / 編集 / パッチのより深い診断を実行。 |
| `shelly-update-clis claude rollback` / `agy rollback` | Claude Code または Antigravity を 1 つ前の版に戻します。離れた版は保留になるので、更新ですぐ戻ってくることはありません。 |
| `shelly-update-clis codex --check-only` | 現在の Codex ランタイムをプローブ。ランタイムのインストールは通常 Updates UI から行います。 |
| `shelly-cs` / `cs` | GitHub Codespaces のヘルパーコマンド。 |
| `shelly teach start [name]` / `stop` / `cancel` / `status` | 実行したコマンドを再利用可能なワークフローとして記録します（[学習ループ](#学習ループ)参照）。 |
| `shelly install <pack>` / `shelly install --list` / `shelly uninstall <pack>` | 追加ツールパック（`dev-tools`: python3, sqlite3, jq, make, gh / `editor-tools`: vim, tmux, nano, less, unzip, rg）。各リリースビルドがパックアーカイブの sha256 を固定しており、ダウンロード後に検証してから展開します。インストールしたツールはオフラインでも、開いたままのタブでもすぐ使えます。パックのツールが無いときは `<cmd> is available: shelly install <pack>` と表示され、コマンドを実行しない限り何もダウンロードしません。現状これらのツールは APK にも同梱されているため、パックが意味を持つのはコピーが欠けている場合だけです。 |
| `shelly workflow list` / `show <name>` / `run <name>` / `delete <name>` | 保存済みワークフローの一覧・表示・現在のターミナルでの再生・削除。 |
| `shelly agent add "<依頼>"` / `show` / `confirm` / `reject` / `list` | **Experimental。** 普通の言葉からエージェントの下書きを作らせ（AI ペインの `@agent` と同じフロー）、解析した要約を表示します。承認されるまで何も登録されません。承認は Shelly のチャット、通知（端末のロック解除が必要）、または —— Settings で許可していれば —— 要約を確認したうえで `shelly agent confirm <requestId> <hash>`。`list` は登録済みエージェントを表示します（読み取り専用）。 |
| `shelly device <battery\|info\|clipboard\|notify\|toast\|vibrate\|tts\|share>` | スクリプト・エージェント・Codex から使えるスマホ機能。バッテリーと端末情報（JSON）、クリップボード、通知、トースト、バイブ、読み上げ、共有シート（[シェルからスマホの機能を使う](#シェルからスマホの機能を使う)参照）。 |
| `shelly codex pair` / `code` / `trust` / `untrust` / `status` / `stop` / `autostart` | **Experimental。** Codex のリモート操作（`codex remote-control --no-daemon`）をこのタブで（`pair --background` なら切り離して）ホストし、ChatGPT アプリの Codex に入力するペアリングコードを有効期限つきで表示します。`code` は新しいコードを表示、`trust <dir>` はフォルダを信頼済みの Codex プロジェクトにしてアプリから開けるようにし、`untrust <dir>` で外します。`status` / `stop` はバックグラウンドのホストを管理、`autostart off\|status` は「ChatGPT との接続を維持」を操作します（オンにできるのは Settings だけ）。ChatGPT のサインインが必要です。 |

**まず試すなら:** プロバイダのキーを 1 つ設定したら、任意のペインで `@agent` に続けて普通の言葉の指示と時刻を書いてみてください。例: `@agent 毎朝8時に、最新の量子コンピュータに関する論文とニュースを集めて、要約して Obsidian に保存して`。Shelly はこれを端末上のスケジュール済みエージェントに変換します（[上のデモ](#動作デモ)がまさにこれです）。

### シェルからスマホの機能を使う

`shelly device` を使うと、スクリプト・エージェント・Codex が、別のアドオンアプリを入れなくてもスマホの機能をいくつか使えます。よく使われる Termux:API コマンドの一部を Shelly に組み込んだものです。*実機検証済み（Galaxy Z Fold6、N=1、2026-11-03）: `battery`、`info`、`notify`（表示・置き換え・削除）、Shelly が画面に出ているときの `clipboard get`。*

| コマンド | 内容 |
|---|---|
| `shelly device battery` | バッテリー残量、充電状態、給電の種類、状態、温度、電圧を JSON で表示 |
| `shelly device info` | メーカー、機種、Android のバージョン、画面サイズと密度、ロケール、タイムゾーン、ネットワークの種類（wifi / cellular / none）、Shelly のバージョンを JSON で表示。IMEI・シリアル番号・Android ID・IP/MAC アドレスなどの識別子は含めません |
| `shelly device clipboard get [--json]` | クリップボードの文字列を表示。Android はフォーカス中のアプリにしかクリップボードを読ませないため、Shelly が画面に出ているときだけ動き、それ以外は exit 3。読み取るたびにスマホに「スクリプトがクリップボードを読み取りました」と表示されます |
| `shelly device clipboard set [--sensitive] <text \| ->` | クリップボードに設定。文字列を渡すか、`-` で標準入力から読みます（`date \| shelly device clipboard set -`）。どちらも無いと拒否するので、うっかりクリップボードを空にすることはありません。`--sensitive` はクリップボードのプレビューに内容を出しません |
| `shelly device notify [--title T] [--id N] <text>` | Shelly 専用の **スクリプト** チャンネルに通知を出します（Android の設定でミュート可）。同じ id（0〜9999、既定 0）で出すと置き換わります。`notify --remove N` で消去 |
| `shelly device toast <text>` | 短いトーストを表示。システムのメッセージと見分けられるよう「スクリプト:」を先頭に付けます |
| `shelly device vibrate [ms]` | バイブ（既定 300ms、上限 2000ms） |
| `shelly device tts [--lang en-US] <text>` | Android の読み上げ（TTS）。`--lang` を指定しなければスマホの言語で読み上げます |
| `shelly device share --file <パス>` / `--text <テキスト>` | Android の共有シートを開きます。共有先のアプリは自分で選びます。Shelly がバックグラウンドのときは、Android がバックグラウンドからの画面表示を禁止しているため、代わりにファイル名入りの「タップして共有」通知が出ます。ファイルは Shelly のホームか共有ストレージ（`/sdcard`）内で、隠しファイルや隠しフォルダ（`.` で始まるもの）の中にないものだけ。`~/.ssh`、`~/.codex`、`~/.shelly`、`.env` などは拒否します。共有するのはその時点のコピーで（30分後に削除）、元のファイルではありません。スクリプトでは必ず `--file` か `--text` を付けてください。付けない場合、既存ファイル名の引数はファイルとして共有されます |

```bash
$ shelly device battery
{
  "level": 83,
  "charging": true,
  "plugged": "usb",
  "status": "charging",
  "health": "good",
  "temperatureC": 31.5,
  "voltageMv": 4123
}
$ make && shelly device notify --title Build "ビルド完了" || shelly device vibrate 800
```

- **終了コード:** 0 成功、1 失敗、2 使い方の誤り、3 権限が無い・今はできない（通知オフ、バックグラウンドでのクリップボード読み取り、TTS の音声が無い）、4 レート制限、124 Shelly から応答なし（操作は実行されている可能性があるので、再実行の前に確認してください）。エラーは標準エラー出力に出ます。`shelly device --help` と `shelly device <command> --help` は使い方を表示するだけで、何も実行しません。
- **レート制限:** notify は 1 分に 30 回、toast・vibrate・tts は 10 回、share は 5 回まで。ループするスクリプトやエージェントがスマホを通知などで埋め尽くさないようにするためです。
- **クリップボードのプライバシー:** `clipboard get` は、コピーしたもの（パスワードやワンタイムコード）を、実行したプログラムにそのまま渡します。ChatGPT アプリから操作している Codex も含みます。エージェントのコマンドゲートは、引用符の付け方に関係なくこれを秘密ファイルの読み取りと同じに扱い、必ず先に確認を求め、最も自律度の高いレベルでは拒否します。橋渡し用のファイルを直接読むことも同じく扱います。読み取るたびに「スクリプトがクリップボードを読み取りました」のトーストと通知が出て、応答ファイルは15秒以内に削除されます。Android 自身も「Shelly がクリップボードから貼り付けました」と表示することがあります。
- **仕組み:** コマンドは Shelly のホームにリクエストファイルを書き、アプリがネイティブで応答します（`shelly closepaw` と同じファイルの橋渡し）。アプリが動いていれば、Shelly がバックグラウンドでも動きます。
- このバージョンに含まれないもの: 位置情報、カメラ、マイク、SMS、連絡先、通話履歴。どれも先に明示的な権限の確認フローが必要です。

---

## ランタイムモデル

エージェントの下にあるのが Shelly の構造的な強みです。ランタイムそのもの――あなたのファイルと同じ端末上のシェルで動くネイティブ PTY と、管理された Codex CLI。そしてその上に重なる API ベースのエージェント。WebView ターミナルでも、リモート IDE クライアントでもありません。

Termux や proot、あるいは別の Android ターミナル環境で AI コーディング CLI のワークフローが行き詰まったなら、Shelly は実機 Android の制約（bionic libc、`linker64` の exec ルール、`app_data_file` に対する SELinux）を前提に組んだ、メンテナンス済みの端末内環境を提供します。

壊れやすいターミナルスタックなし。WebView ターミナルのクラッシュなし。コピペ駆動のワークフローなし。

- **ネイティブ実行パス** — Codex はリモートブリッジやソケットターミナルではなく、Shelly がアプリとして所有するネイティブ PTY（JNI `forkpty`）上で動きます。
- **「最新」を盲信せず、管理する** — 各 APK には固定バージョンの Codex ランタイムが同梱されており、Updates UI からはローリングの `codex-runtime-latest` リリースにある検証済みの新しいランタイムを、次の APK を待たずにインストールできます。
- **状態が見える** — 直近のターミナルログをアプリ側で表示できるので、バージョンのズレや起動失敗を端末上でそのままデバッグできます。
- **どのアカウントが何を動かすか** — AI ペインのチャットは、あなたが設定した明示的な API プロバイダだけを使います。エージェントのステップは CLI ワーカーでも動きます: Codex（あなたの ChatGPT サインイン）と Claude Code（Settings → Anthropic API Key があればそれ。無ければ、有人実行はサインイン中のサブスクリプション、無人実行は Settings →「Claude subscription for unattended runs」がオン〈既定〉のときだけサブスクリプション）。CLI のステップはすべて同じコマンドゲートを通ります。

ここが Shelly を「ターミナルの皮」以上のものにしている部分です。動きの速い CLI を Android 上で配布しつつ、更新作業をユーザーに押し付けずに済んでいる理由でもあります。

### リリースサーフェス

| 対象 | 状態 | 意味 |
|---|---|---|
| **Codex CLI** | サポート対象（同梱） | 素の `codex` は、Shelly がアプリ内デバイスコード認証で `~/.codex/auth.json` を検証・作成したあと、ネイティブ PTY 上で通常の Codex TUI を起動します。エージェントのワーカーにもなります。 |
| **Claude Code** | サポート対象、1 コマンドで導入 | 同梱しません。`claude-install` で端末が Anthropic から公式の無改変の linux-arm64 版を取得します（[詳細](#claude-code)）。`claude` で TUI が起動し、エージェントのステップはレビュー済みの版を、Codex と同じゲートを通るワーカーとして使えます。 |
| **Antigravity**（`agy`） | ターミナルのみ | `agy-install` / `agy`。エージェントのワーカーやロールのエンジンにはならず、エージェントやスケジュールから起動することもありません。Settings → Front agent で、最初のターミナルタブにその TUI（または `claude`）を開けます。 |
| **AI ペインのチャット** | API 経由でサポート | 設定済みプロバイダ（Gemini API・Cerebras・Groq・Perplexity・OpenRouter〈有人の AI ペイン利用のみ〉・ローカルの OpenAI 互換サーバー）を使います。 |
| **バックグラウンド / エージェントのステップ** | API・ローカル LLM・CLI ワーカー | API とローカルのステップは上のプロバイダを使います。CLI のステップは Codex（ChatGPT サインイン）か Claude Code（Anthropic API キー、または[サインイン](#サインイン)に書いたとおりサインイン中のサブスクリプション）で動き、すべて同じコマンドゲートを通ります。 |
| **Gemini API** | 設定済みなら利用可 | Gemini API キーを設定すると、AI ペイン、`@gemini` ルーティング、`@team`、マルチモーダル / API ベースのタスク、バックグラウンドエージェントで使えます。（これは API プロバイダとしての話で、Gemini CLI は同梱していません。） |

### Claude Code

ターミナルで `claude-install` を実行するか、Builds 画面の Claude Code の **導入** をタップします。そのあと `claude` を実行してサインインするか、**Settings → Anthropic API Key** を設定します。

Shelly は Claude Code を同梱も再配布もしません。端末が直接ダウンロードし、何も改変しません。

- **Claude Code** は Anthropic のリリース用バケットから取得します。マニフェストには、Anthropic が公開しているリリース鍵（Shelly に固定）の署名が必要で、そのマニフェストの SHA-256 とサイズがダウンロードと一致しなければなりません。
- **glibc ライブラリ**（約 30 MB）は Termux の `termux-glibc` パッケージから取得します。Shelly に固定した鍵でリポジトリ索引の署名を確かめ、パッケージのハッシュを索引と照合します。`apt` と違い、索引の古さは確かめません。
- 新しい版は、置き換える前に `--version` と `--help` で試します。失敗すれば前の版のまま残り、2 回失敗すると新しい版は保留になります。署名や checksum の失敗ではすぐ保留します。

Shelly は自前のユーザーランドのローダで Claude Code を起動します（root も proot も不要）。Android は Anthropic の対応システムの一覧に無いので、この経路は Anthropic のサポート対象ではありません。Claude Code は Anthropic のソフトウェアで Anthropic の規約が適用され、サインインは自分のアカウントまたはキーで行います。

**更新。** Builds 画面に導入済みの版と最新版が出て、**更新** と 1 つ前の版に戻すボタンがあります。更新は `latest` チャンネルを使います。**Wi-Fi で自動更新** は既定でオフで、オンにするとアプリの起動時に（最短で 6 時間に 1 回）、従量制でない Wi-Fi のときに確認します。Claude Code 内蔵のアップデータは止めているので、版を変えるのは Shelly だけです。実行中のセッションには影響せず、新しい版は次に `claude` を起動したときから使われます。1 版は約 350 MB で、現在と 1 つ前の版を残します。

**エージェントが使うのは最新版ではなく、レビュー済みの版です。** エージェントの安全性は Claude Code の細かな動作に依存していて、その確認は 1 つの版（2.1.314）に対して行っています。更新でエージェントの版が変わることはありません。`claude-install --agent` を実行するか **エージェントで使う** をタップするまで、Claude Code を使うエージェントのステップは止まり、その手順を案内します。このときレビュー済みの版も別に約 300 MB ダウンロードします。

以前に手動で配置した Claude Code は、`claude` ではそのまま動きます。エージェントは `claude-install` を一度実行するまで止まります。実行すると手元のファイルを管理下に入れ、それがレビュー済みの版と完全に同じなら、ダウンロードなしでエージェントも使えるようになります。違う場合は `claude-install --agent` でレビュー済みの版をダウンロードします。

### Antigravity

`agy-install` は Google の公式 Android 版を取得し、Google のマニフェストにある SHA-512 を確かめて、同じ形で版を管理します。更新の仕組みは同じで、Antigravity 内蔵のアップデータは止めています。このファイルに Google の署名は無いので、検証の強さは HTTPS とそのマニフェストの範囲です。Shelly は更新の確認のために Antigravity を起動しません。ハッシュと、Android ARM64 の実行ファイルであることだけを確かめます。そのため起動しない版は `agy` を実行したときに分かり、`shelly-update-clis agy rollback` で戻せます。

---

## Shelly ではないもの

Shelly は Termux の皮でも、WebView ターミナルでも、リモート IDE クライアントでもありません。Android のターミナルスタックをアプリ内で自前で持ち、あなたのファイルと同じシェルで Codex を端末上に動かし、そのターミナルの隣に API ベースのエージェントを並べます。コピペやクラウドワークスペースを経由させることはしません。

クラウドエージェントサービスでもありません。スケジュール済みエージェントは端末上で、あなたのキーで動きます。サーバー側のコンポーネントもサブスクリプションのランナーもありません。スマホの電源が切れていれば何も動かないし、そのことを取り繕いもしません。実行漏れは隠さず表に出します。

メッセージングプラットフォームの公式ボット運営者でもありません。Discord bot も Slack app も WhatsApp/Signal Business API 連携もなく、作る予定もありません――それは Hermes のようなサービスが採る、サーバーを前提としたサーバー常駐ボットのモデルで、Shelly にはそのサーバーがありません。代わりに用意しているのは端末上で完結する代替手段です。通知トリガーのエージェント経路（`lib/notification-inbound.ts`）はどのアプリの Android 通知にも反応します――パッケージ許可リスト、送信者名の完全一致、そしてトリガーとなったテキストは常に「信頼できないデータ」で指示としては扱わない、という条件つきで。この仕組みなら LINE・Discord・Slack・WhatsApp・Signal、あるいは通知を出すものなら何でもカバーでき、プラットフォームごとのボット登録や審査は一切不要です。

Termux のインストールなし。proot なし。ttyd なし。リモートブリッジなし。クラウドランナーなし。

---

## 機能

> 以下は現行ビルドで実装済みのパスについての記述です。

### ハイライト

| | |
|---|---|
| **出典付きの多段ブリーフィング** | 調査 → 要約 → 執筆のエージェントは、Perplexity が返した出典を全ステップに引き継ぎます。出典で裏付けられない主張は落とされ、各項目は `[n]` の番号を保ち、保存される markdown の末尾には `## Sources` の一覧が追加されます。ステップ間の受け渡しは、エージェント自身のチャットスレッドに短い行として書き込まれます。*実機検証済み（Galaxy Z Fold6、N=1）。* |
| **端末上で動く自律エージェント** | 普通の言葉で言えば、スケジュール済みエージェントがスマホの上で*自分だけで*（画面が消えた状態で）動き、あなた自身のキーとツールを使い、実行したことを知らせます。クラウドエージェントが届かない場所――あなたのファイル、ターミナル、ローカル LLM、端末そのもの――で動くのが強みです。*現時点では N=1 の検証です。[ステータス](#ステータス)を参照してください。* （[詳細](#自律エージェント)） |
| **Shellyコンパニオン** | 既定のローカル人格のAIペインは、プロバイダー名を冠したフォームではなく、**Shelly**という一人の常駐する相棒です――どの返信にもプロバイダータグは付きません。会話はAIペインや分割をまたいで続き、プロバイダーを切り替えるたびに会話内容を自動でShelly自身のメモリへ蒸留し（Settingsから閲覧/編集可能）、確認して覚えた好みはShelly自身とすべてのバックグラウンドエージェントで共有され、完了したエージェントの結果も同じスレッドへ自動で入ります。明示的なプロバイダールートはペインごとの独立した履歴を保ち、そこへ切り替える/そこから抜けるときには直近のコンテキストを短く引き継ぎます。 |
| **マルチプラットフォーム配信** | エージェントの成果物は通知や Obsidian の下書きに限りません。Bluesky・Discord・Slack・Telegram・Mastodon・Misskey・WordPress・X に直接投稿したり、Webhook を叩いたりできます。プラットフォームごとのキーを一度保存すれば、あとは普通の言葉でエージェントに向き先を指示するだけ。*Bluesky はライブで端から端まで検証済みです。* |
| **通知トリガーのエージェント** | エージェントはスケジュールだけでなく、他アプリ（LINE、Discord、Slackなど、許可リストに入れたもの）が条件に合う通知を出したときにも発火できます。まずパッケージの許可リストで絞り込み、次に送信者名の完全一致でさらに絞ります（未設定なら fail-closed）。トリガーとなったテキストは常に「信頼できないデータ」として注入され、指示としては扱われません。これとは別に、オプトインの **Telegram inbound gateway**（既定OFF）は認可した1つのチャットから`@agent`メッセージを受け取り、Shelly での確認待ちとしてキューします。 |
| **エージェントによるブラウザ自動操作** | エージェントは Browser ペインで既に開いているページに対して click / fill / テキスト抽出ができます。意図的に狭いアクション集合（ナビゲーションも任意スクリプト注入もなし）で、明示的なページURL許可リストとアクションごとの承認タップでゲートされます。ページ由来の出力は次のケイパビリティ境界で常に「信頼できない」扱いです。 |
| **ペインをまたぐ知能** | 「エラーを直して」と言うだけ。AI がターミナルを読み、修正を提案し、ワンタップで実行。コピペはゼロです。 |
| **Ask AI（AI への引用）** | ターミナル出力を長押し → 選択メニューの **Ask AI** で、AI ペインの入力欄に引用されます（1 行なら引用ブロック、複数行ならフェンス付きブロック）。あくまで下書きで、あなたが送信するまで何も送られず、伏字の秘密入力欄には決して引用されません。*実機検証済み（Galaxy Z Fold6、N=1）。* |
| **ティーチモード** | `shelly teach start <name>` でターミナルで実行したコマンドを記録し、`shelly teach stop` で保存済みワークフロー（`~/.shelly/workflows/<name>.sh`）に変換します。失敗したコマンドや秘密情報らしき行は除外し、その場では何も実行しません。変換は既定で端末上の LLM を使い（クラウドはオプトインした場合のみ）、ルールベースのフォールバック付き。`shelly workflow run <name>` で再生できます。*実機検証済み（Galaxy Z Fold6、N=1）。* |
| **AI→ターミナル挿入** | AIチャットの返信内にある ` ```bash ` のフェンス付きコードブロックには、Copyの隣に**挿入**ボタンが付きます。タップするとフォーカス中のTerminalペインの入力行にコードが入ります(自動Enterなし、実行前に確認可能)。ターミナルペインが開いていなければ新規に開いて挿入をキューします。*2026-08-31に実機検証済み。* |
| **Nacre Bridge** | Shellyが前面表示中、現在のディレクトリ・gitブランチ・安全な直近コマンド用語(生コマンドや秘密情報は含まない)の一部を、著者自身が開発しているAndroid IME [Nacre](https://github.com/RYOITABASHI/Nacre) と共有し、かな漢字変換の候補が実際の作業内容に寄るようにします。コンテキストファイルはShellyが前面から外れた瞬間に削除されます。Nacre側でも、Shellyにフォーカスがあることを検出する「Dev Mode」が自動変換の誤変換を抑制し、記号パネルをプログラミング向けタブにデフォルトで開きます。Nacreのインストールが必要。設定 → Nacre連携でON/OFF切り替え可能(デフォルトON)。*2026-08-31に実機検証済み。* |
| **AI Edit のゴールデンパス** | サイドバーでファイルをタップ → プレビュー → `[✨ AI]` → 変更内容を説明 → hunk 単位で承認 → ディスク上のファイルが書き換わり、プレビューが自動でリロードされます。 |
| **端末上での Codex apply_patch** | Codex のファイル編集は、シェル頼みのフォールバックではなく、エージェントのネイティブ patch ツール経由で Android 上に着地します。 |
| **ネイティブ PTY（JNI forkpty）** | Kotlin + C、PTY の fd を直接扱い、TCP / ソケットのブリッジなし。WebView ターミナルではなく、組み込みのネイティブターミナルです。 |
| **バッテリー同梱** | bash、Node.js、Python 3、git、curl、ssh、sqlite3、tmux、vim、less、make、ripgrep、jq が APK の中に入っています。Termux は不要です。 |
| **10 種類のペイン** | Terminal、Agent Chat、AI、Browser（+ バックグラウンド再生）、Markdown、Preview、Ask、Agent Runs、Memory Workbench、Monitor。最大 4 つまで自由に分割でき、ペインのヘッダーから任意の 2 つを入れ替えられます。 |
| **マルチエージェント AI** | API ベースの Gemini・Cerebras・Groq・Perplexity・OpenRouter・ローカル LLM に加え、フォアグラウンドの Codex ターミナル CLI。エージェントのステップは Codex や Claude Code を CLI ワーカーとして使うこともでき、どちらも同じコマンドゲートを通ります。自動ルーティング、または対応するものは `@mention` で指定できます。 |
| **MONITOR ペイン + ウィジェット** | 実行中のエージェントをカメラの壁のように表示します。ステップごとに 1 チャンネル（ロール名つき）、プロバイダー、進捗、トークンと料金、OK / NO と打って答える承認待ち、ステップの MAP 表示。チャンネルをタップすると、そのステップのプロバイダーを実行中に切り替えられます。4×3 / 4×2 のホーム画面ウィジェットは、待機中はロールの一覧を、実行中は同じ実行を REC 表示します。*ペインとウィジェット（待機中のロール一覧、実行中の REC）は実機検証済み（Galaxy Z Fold6、N=1）。* |
| **打って承認** | エージェントの承認待ちはエージェントのチャットと MONITOR に表示され、OK / NO と打って答えます（2 件待っているときは `ok <hash>`）。有人の CLI ステップは最大 10 分、答えを待ちます。答えになるのはチャットの入力欄で打った文字だけで、音声の文字起こしでは承認できません。 |
| **裏でも実行が続く** | 有人の実行は、Shelly を閉じても端末を折りたたんでも続き、その間も「承認なしで実行」の自動応答が動きます。*実機検証済み（Galaxy Z Fold6、N=1）。* |
| **継続モード** | 「止めるまで続けて」と言うと、エージェントをクールダウンを挟んだ短い反復として動かします。停止は Stop、STOP-ALL、50 回、24 時間、3 回連続の失敗、または有料 API の日次予算（既定 0）。 |
| **STOP-ALL** | すべてのエージェントを止めます。今後のアラームだけでなく、実行中のチェーンや executor の実行も止め（止めた実行は「Done.」ではなく「止まった」と報告）、RESUME で戻せます。*実行中の Codex ステップの停止は実機検証済み（N=1）。* |
| **ローカル LLM（端末上、llama.cpp）** | Qwen3.5 系モデルを同梱の llama.cpp / llama-server フローで端末上で動かします。実際のデフォルトはQwen3.5-0.8B(バックグラウンド/自律実行でも常駐できる軽さ)、RAM・バッテリーに余裕があるオンデマンド用途にはQwen3.5-2Bへのアップグレードを推奨、Qwen3 1.7Bはその中間、4B以上は短時間の品質確認に限定しています。llama.cpp のダウンロードはリリース b11433 に固定し、sha256 で検証します。MiniCPM5-2B は **Experimental** として載せているだけで、Fold6 で評価したうえで不採用としました（[ステータス](#ステータス)参照）。 |
| **Android 上の Codex** | 上流を盲信せずに Codex を「管理された最新」に保ちます。各 APK は固定ランタイムを同梱し、Updates UI は検証済みランタイムリリースへ昇格でき、Reset で同梱ランタイムに戻せます。Codex は Shelly 自前のデバイスコードログインラッパーとともに、ネイティブ PTY 上で動きます。proot も root も不要です。 |
| **Scouter ホームウィジェット** | ホーム画面のエージェント起動パッド兼ヘルス一覧です。アプリを開かずに、直近実行予定のエージェント最大3件をそれぞれのステータスグリフ（前回実行の成功 / 失敗 / スキップ）と次回発火時刻つきで表示します。しかも操作可能で、**RUN** は登録済みエージェントを無人実行のゲートを通して起動し、**ASK** は新規エージェントの登録にも使えます——`@agent ...` と打つ（または話す）と、AI ペインに直接打ったときと同じ確認フローに合流します。 |
| **カラーテーマ** | **Case File**（新規インストール時の既定。クリーム色の紙と黒インクのレトロ端末風パレット。専用の DotGothic16 ビットマップフォント〈任意〉、タイプライター風に一文字ずつ現れる AI 返信、ブート風の切り替え演出付き）と Blue / Red / Purple / Green――5 つのプリセットは既存のプリセット ID の上で動くので、実行中に切り替えても設定のマイグレーションなしでシェルが生き残ります。切り替えはライブで、ペイン・設定・モーダル・サイドバー・ターミナル自身の ANSI パレットまで、再起動なしで新しいプリセットに追従します。アプリのフォントはカラープリセットとは別のピッカーになったので、どのテーマでもどちらのフォントでも使えます。この README のスクリーンショットは Case File です。 |
| **音声入力** | コマンドや AI プロンプトを話しかけられます。Groq キーがあれば Groq Whisper が文字起こしを担当し、無ければ Android の端末内音声認識（キー不要、API 31 以上）にフォールバックします（Settings → Voice Input で端末内に固定すれば、音声はネットワークに出ません）。そのテキストを VoiceChain がキーボードと同じ入力ルーターに流します。 |
| **リアルタイム音声（Gemini Live）** | オプトインの全二重音声モード。録音 → 文字起こし → 送信を繰り返すターン制ではなく、話しかけると音声で返答が返り、割り込みはサーバー側で処理されます。通常の音声入力とは別のトグルです（Settings → Realtime Voice、既定 OFF）。テキストと違い、Gemini Live API 経由の音声は無料枠のキーでもトークン課金される点に注意してください。 |
| **A2A サーバー（Agent2Agent）** | オプトインのローカル HTTP サーバー（Settings → A2A Server、既定 OFF）。標準の [A2A プロトコル](https://a2a-protocol.org/) の Agent Card と `list_agents` スキルを公開し、同じネットワーク上の A2A 対応エージェント / ツールから Shelly に登録済みのものが見えるようにします。現時点では読み取り専用で、実行や書き込みのスキルは公開していません。 |
| **MCP サーバー** | オプトインのローカル [Model Context Protocol](https://modelcontextprotocol.io/) サーバー（Settings → MCP Server、既定 OFF、bearer トークン認証）。読み取り専用ツール――`device_status`・`list_agents`・`list_repos`・`git_status`・`read_agent_audit`・`read_article_history`・`list_drafts`・`read_draft`・`read_chat_requests`、さらにそれぞれ専用のスイッチの背後にある `read_terminal_output`・`read_logs`・`get_settings`――で、任意の MCP クライアントからスマホ上で動いているものを覗けます。型付き操作 `run_agent` / `get_run_result` / `put_stream_feed`（Settings → Agents →「MCP: Allow typed operations (run agents)」）は、Shelly の同意ルールの下で登録済みエージェントを起動します。`run_command` と `write_file` は「MCP: Allow exec/write」をオンにしない限り無効で、オンにしても呼び出しのたびにスマホでの承認タップが必要です（Settings の持ち主専用スイッチ 2 つのどちらかを入れた場合を除く。[外部エージェントと MCP](#外部エージェントと-mcp) 参照）。旧来の仕様リビジョン（セッションのハンドシェイク）と、ステートレスな 2026-07-28 リビジョンの両方を話します。詳細: [外部エージェントと MCP](#外部エージェントと-mcp)。 |
| **エージェントの安全ルール（ベータ、既定 OFF）** | POLICY-001: 普通の言葉でルールを伝えられます（「お金が絡む操作は必ず聞いて」「Xへの投稿は下書きまで」）。復唱されたうえで、あなたが確認したときだけ保存され、一覧表示や取り消しも同じく言葉で行えます。あなたが起動したのではない実行（スケジュール・ウィジェット・通知・起動時）は読み取り / 下書き / 通知に限定され、同じ種類のアクションを何度も問題なく承認すると、以後は聞かずに実行するかを提案することがあります（支払い・投稿・ネットワーク送信・高リスクのコマンドには決して提案しません）。既定 OFF（Settings → Agent Safety Rules (beta)）。 |
| **実行中の常駐通知** | スケジュールまたは手動で起動したエージェントは、実行結果の通知だけでなく、実行中ずっと「▶ 実行中」の常駐通知を出します。実行中の状態が、終わってから初めて分かるのではなく通知シェードから見えます。 |

### 自律エージェント

やってほしいことを普通の言葉で言うと、Shelly はスケジュール済みエージェントとして登録します。エージェントは**端末上で、単独で**動きます――画面が消えていても。Android の **AlarmManager**（`setExactAndAllowWhileIdle`。Termux 上の cron と違い、Doze 下でも発火するよう設計されています）で起き、**あなた自身のキーとツール**で端末上で動き、**実行したことを知らせます**（通知 + エージェントごとの次回 / 前回実行の表示。想定された実行が記録されていなければ実行漏れの警告も出ます）。

売りは「クラウドエージェントより賢い」ことではありません。**クラウドエージェントが届かない場所で動く**ことです。あなたのファイル、あなたのターミナルとスクリプト、あなたのローカル LLM、そしてスマホそのもの。

これは決まりきった機能ではなく、**自分のツールに向けて使う能力**です。例を 1 つ挙げます:

```
@agent every day at 8am, collect the latest quantum computing papers and news,
and write the primary-source links + a short summary to my Obsidian vault
```

このスケジュールで登録されたエージェントは、発火するとスマホを起こし、Perplexity で調査し、日付とソース付きのサマリを Obsidian に落とします。無人で、上のデモと同じ実行です。スケジュールもソースも出力先も、自分のものに置き換えてください。

スケジュール指定は繰り返しだけでなく、相対的な*開始時点*も理解します。「来週から毎朝ニュースをチェックして」と言えば、エージェントはいま登録されつつ、最初の発火は解決された日付まで保留され、うっかり明日動き出すことはありません。（登録とチャットでの確認のパスは実機で確認済みです。）

スケジュールは **1 回きり**にもできます。「5分後に」「今日の14時55分」「明日の朝8時」、"in 5 minutes"、"at 14:55" と言えば、正確なアラームで 1 回だけ発火し、そのあとは退役するエージェントとして登録されます（実行ログ付きで一覧には残ります）。相対的な遅延はあなたが確認をタップした時点から数え、繰り返しを表す語のない時刻だけの指定は、登録前に必ず「1 回きり」という解釈として提示されます。再起動をまたいだ場合、取りこぼした 1 回きりの実行は 10 分の猶予内なら追いつき実行し、それを過ぎたものは「実行漏れ」として記録します――遅れて発火することはありません。（"in 5 minutes"、"at 14:55"、「5分後に」で実機検証済み。）

**出典付きブリーフィング。** 多段チェーンに Web 調査（Perplexity のステップ、または明示的な Web / ニュースの手がかり）が含まれる場合、Perplexity が返した出典は、後続の要約 / 執筆ステップまで引き継がれます。エージェントのアクションが走る前に、各項目は出典を引用している必要があり、その中の数値・名前・固有名詞は出典の本文に現れていなければなりません。そうでなければ、その項目は調査結果自身の言い回しに書き直されるか、落とされます。出典のない前置きや締めの文は落とされ、`## Sources` の一覧（タイトル・リンク・日付）が末尾に追加されます。取得した出典テキストは「信頼できないデータ」として囲われます。検証できるものが何も残らなければ、出典なしのブリーフィングを保存するのではなく fail-closed で止まります。調査ステップは、日本の学術記事データベース **AIDB** も、その MCP エンドポイント経由で使えます: AIDB のキーが端末に設定されている場合（配置は上記の `apply_staged_env_secret` 経由）、記事パイプラインの調査ステップは Perplexity と並行して AIDB を検索し、その項目は AIDB 由来であることを示して、引用できる出典としてブリーフィングに入ります。AIDB に届かない場合は、他の出典だけで実行を続けます。ステップ間の受け渡し（「調査役 → 要約役: 3件の項目を渡しました…」）はエージェント自身のチャットスレッドに短い行として書き込まれるので、ログを開かなくても実行の流れを追えます。

無人実行のうち、アクションがローカルの `draft` ファイル（スコープされた出力フォルダ内）か `notify` だけのものは、手動承認のタップを待たなくなりました――どちらも端末の外に出ないからです。それ以外のアクション（webhook、CLI、SNS 投稿など）は引き続き承認が必要で、安全ルールを有効にしている場合はそちらが優先されます。

**ClosePaw への引き継ぎ（Experimental）。** エージェントから、オープンソース（Apache-2.0）の Android スマホ操作エージェント [ClosePaw](https://github.com/imoonkey/closepaw) にタスクを引き継げます。「ClosePawでChromeを開いて東京の天気を検索して」（"have ClosePaw open Chrome and search the weather in Tokyo"）のように言うだけです。アクション承認まで進んだ実行は、まず Shelly の Review で「ClosePaw に引き継ぎ: <ゴール>」を確認します（ここでの説明は、アプリ内の承認ハンドラーの動作です）。ただし実行は、それより前のポリシーの事前チェック（preflight）の段階で拒否される場合もあり、その場合は Review の確認は出ません。また、アクション承認まで進んでも、ポリシーエンジンが拒否（deny）または下書きのみ（draft_only）と判定すれば、通常は Review の確認なしに自動で却下されます（ただし、その却下の記録に失敗した場合は、自動受け入れは妨げられたまま人による Review に回ります）。また、MCP 経由で作成または変更されたエージェントは、その入口汚染（ingress taint）のため、ポリシーやどちらのバイパスよりも先に、確認なしでそのアクションが却下されます。Shelly はその却下の記録を試みますが、記録できない場合、その要求は却下されずタイムアウトするに任されます。ヘッドレスの承認ハンドラーしか使えない場合、ClosePaw の引き継ぎ要求は回答されず、Review の確認も却下の記録もないままタイムアウトすることがあります（Review の確認の例外は、このポリシーによる自動却下、この MCP 経由の却下、そのエージェントと一緒に事前承認されたステップ、「ClosePaw を承認なしで実行」スイッチが ON で、かつ実行がアクティブな状態にあり、その実行で一度きりの引き継ぎ枠が残っている場合（承認要求は再確認され、発火の前に引き継ぎ枠が確保されます）です。[外部エージェントと MCP](#外部エージェントと-mcp) 参照）。公式の ClosePaw では、さらに「External Goal」の確認が出てから動きます。公式の ClosePaw は結果を返さないため、実行は結果つきの成功ではなく **「ClosePaw に引き継ぎ済み」** で終わります。エージェントの起動が成功した場合は常にこの形で終わります。その起動には結果コールバックが含まれないため、報告されるのは引き継ぎ自体であり、ClosePaw の最終結果ではありません。既知の理由で受け手が拒否した場合は、代わりにエラーとして報告されます。結果を返すのは、後述する追跡されるシェル経路（バックグラウンド入口を使う `shelly closepaw --wait`）の役割です。ClosePaw は GitHub のリリースから各自でインストールし、API キー / OpenAI 互換エンドポイントで設定してください（Shelly の小型オンデバイスモデルでは ClosePaw を動かせません）。公式ビルドを使う場合、Shelly のターミナル（その中で動く Codex セッションを含む）からは `shelly closepaw "Chromeを開いて東京の天気を検索して"` で直接引き継げます（同意は ClosePaw 側の Run 確認。5 秒に 1 回まで、30 秒より古い要求は破棄）。Shelly がバックグラウンドのとき（ChatGPT アプリから Codex を操作している時など）も動きます。重ねて表示の許可で ClosePaw を直接起動できる場合は、Shelly はまず直接起動を試みます。直接起動できないか、試行時にエラーが発生した場合は、「ClosePaw に引き継ぎ」通知を出そうとします。その通知をタップすると、ClosePaw のアクティビティが開きます。**Shelly が信頼する ClosePaw ビルド（任意）:** [RYOITABASHI/closepaw](https://github.com/RYOITABASHI/closepaw) からビルドした ClosePaw の変種（`shelly-trusted-caller`、APK は https://github.com/RYOITABASHI/closepaw/releases/tag/shelly-v0.1.0-2 ）は、Shelly から起動されたときは ClosePaw 自身の確認を省きます。このビルドの承認は Shelly が管理するためです。インストールするには、先に公式の ClosePaw をアンインストールする必要があります（署名が異なるため）。Shelly はその署名証明書がピン留めしたものと一致するときだけ信頼済みとして扱い、公式の ClosePaw にはトークンを渡さないので、公式版では確認ダイアログが残ります。変種を入れて「ClosePaw を承認なしで実行」が OFF の場合、`shelly closepaw "<ゴール>"` はまず承認を求めます。依頼はキューに入り、コマンドはまず `approval-required` の応答そのものを待ち（最大20秒）、そのメッセージを表示して exit 0 で終わります。この待ちは応答に対するもので、スマホでの承認を待つものではありません。ただし exit 0 になるのは、その成功した応答をコマンドが実際に受け取った場合だけです。古くなった要求やレート制限にかかった要求は、承認待ちの依頼が作られる前に Shelly に拒否される場合があり、応答が失敗を伝えた場合や時間内に届かなかった場合は exit 1 で終わります。Shelly はスマホの上でだけあなたに確認します ―― 通知の **Approve** をタップする（端末のロック解除が必要、Android 12 以降。それより前のバージョンでは Shelly を開いてチャットの返信を使ってください）か、Shelly のチャットで `approve <hash>` と返信してください（ただの「OK」は承認になりません）。その承認と結果を実際に待つのは `--wait` 形式（または後からの `wait <requestId>`）だけです。ChatGPT やターミナルからは拒否（`shelly closepaw reject <requestId>`）はできても承認はできず、依頼ごとに承認が必要です（「ClosePaw を承認なしで実行」スイッチが ON の間を除きます）。同じく、変種を入れている間は、ClosePaw のステップを含むエージェントを ChatGPT から承認することはできません。スマホで承認し、登録が成功して、整形済みのゴールが空でなく、封印そのものの保存も成功し、承認済みの下書きと登録されたエージェントのそれぞれに ClosePaw のアクションがちょうど1つだけ含まれ、登録されたエージェントの ClosePaw ゴール（整形済みのもの）と、正確なプロンプト・順序付き指示文面が承認済みの下書きと一致した場合は、そのステップも事前承認されます。ただし、以後の実行でその事前承認が効くのは、実行が対象として有効でアクティブな状態にあり、その実行で一度きりの引き継ぎ枠が残っていて、解決されたゴールが一致し、ポリシーが自動受け入れを妨げていない場合です。以後の実行では封印済みの定義とゴールが再確認されます。その事前承認は、定義が封印済みのものと一致している間だけ有効です。比較対象の値を変える編集をすると封印は一致しなくなり、一致する定義に戻せば、保持された封印が再び使えるようになります。封印そのものが消えるのは、取り消された場合か、そのエージェントについて新しい封印に置き換えられた場合か、保存される封印が上限の200件を超えて古いものから破棄された場合だけです。取り消しや上限による破棄では、エージェントに封印が残らないこともあります。ワンタップ無効化は、ChatGPT からの確認の後に投稿される監査通知で、Shelly がそのエージェントを特定できた場合に提示されるアクションです。その確認経路では封印は作られません。タップが効くのは、ハンドラーがメモリ内に有効で期限切れでない nonce を保持している場合だけです。まずエージェントの無効化が行われ、それが成功した後に初めて、そのエージェントの既存の封印（スマホでの承認で得たものも含む）の取り消しが、定義の編集なしで試みられます。その取り消しはベストエフォートであり、エラーは表面化しません。**バックグラウンド実行（Shelly 用 ClosePaw ビルド v0.1.0-4 以降）:** [shelly-v0.1.0-4](https://github.com/RYOITABASHI/closepaw/releases/tag/shelly-v0.1.0-4) 以降の Shelly 用ビルドでは、Shelly はまず ClosePaw のバックグラウンド入口に依頼を送ります。ClosePaw が自分の仮想ディスプレイで開始した場合は前面に出ず、その間もスマホはそのまま使えます（ClosePaw が操作中のアプリだけは避けてください）。変種がメイン画面での開始を報告した場合は、ClosePaw がメイン画面を操作し、Shelly はメイン画面への引き継ぎとして記録します。ブロードキャストの送信に失敗した場合や、バックグラウンドの受け手が応答しない・タイムアウトする・未知のコードを返した場合は、Shelly は ClosePaw のアクティビティ起動にフォールバックします。アクティビティを直接起動できない場合は、通知を出そうとします。その通知をタップすると Shelly が開き、信頼を再確認したうえで引き継ぎを再試行します（バックグラウンドの受け手への再試行を含む場合があります）。ただし再試行は失敗したり期限切れになったりする場合があり、タップしただけでは ClosePaw の開始は保証されません。また、元のシェルコールバック ID は引き継がれません。通知を出せないとき（通知が無効な場合など）は、信頼済みビルドを使わない `shelly closepaw` の直接実行では、Shelly がバックグラウンドにあり通知がオフだと表示し、Shelly を開いてコマンドを再実行するよう案内します。信頼済みビルドのシェル経路では、起動そのものが例外で失敗した場合（フォールバック通知を出せない場合を含む）に限り、承認済みの引き継ぎは「承認はされたが ClosePaw の起動に失敗した」とだけ表示します。信頼済みの引き継ぎが成功した場合や、既知の理由で受け手が拒否した場合は、それぞれ固有の結果で終わります。この文面はシェル側の承認ハンドラの結果です。シェル経路の結果はシェル要求自体に記録され、ターミナルの wait がその記録を読み戻します。起動メッセージ（仮想ディスプレイで開始した場合は「バックグラウンドで作業中」）は引き継ぎの記録です。シェルの事前承認が有効な場合、`shelly closepaw --wait` はポーリングを始める前にその文面を表示します。ポーリングが始まった後は、実行が進行している間、wait はその文面ではなく進捗を表示します。その呼び出しが最終結果を表示するのは、終了する前に最終状態を読み取った場合だけです。最終コールバックは通常、保存された記録の中で起動メッセージを最終結果に置き換えます（起動処理が戻る前に最終状態が届いた場合は、起動メッセージは記録されず、最初から最終結果が記録されます）が、ループの最後の読み取りの後に届いたコールバックは、期限より前に届いていても、その呼び出しには表示されません。ただし、その呼び出しがすでにタイムアウト（exit 124）で終了していた場合、後から届いたコールバックが保存された記録を更新するのは、まだ登録されている期待と照合して受け付けられた場合だけです。その呼び出し自体はすでに終了しているため、その結果は表示されません。記録には、既知の理由で拒否された場合の対処法（ClosePaw の初期設定の完了、ユーザー補助をオン、重ねて表示の許可、認証情報の追加、ClosePaw が実行中）も具体的に含まれます。エージェント実行では、自身の引き継ぎ結果を別に記録・表示します。Shelly が ClosePaw にメイン画面の操作を求めることはありません。古い ClosePaw ビルドでは従来どおりの起動になります。バックグラウンド入口から開始した実行で ClosePaw の結果が返るのは、そのビルドが応答で結果コールバックを宣言し、実行が追跡されている場合です: `shelly closepaw --wait "<ゴール>"`（または `shelly closepaw wait <requestId>`）が必要に応じてあなたの承認を待ち、ClosePaw の回答を待ち、終了する前に最終状態を読み取った場合だけ回答を表示し、タイムアウトの後に届いた結果も、まだ登録されている期待と照合して受け付けられれば、Shelly に記録される場合があります。ただし、コールバックの宣言は通常の握手であって絶対の前提ではありません。順序付きブロードキャストがタイムアウトしても Shelly は登録した nonce を保持するため、宣言を受けていなくても、対応する最終コールバックが届けば記録できます。ただし、その前にアクティビティや通知へのフォールバックが要求を追跡なし（untracked）と記録してしまう場合があり、その場合は現在の wait が、受け付けられたコールバックがその状態を置き換える前にその untracked の状態を読み取った場合に限り exit 3 で終わります（起動後の書き込みより前にコールバックが届けば、untracked 自体が書かれないこともあります）。追跡されない場合 ―― 古い信頼済みビルドでは、結果コールバックを宣言しないままバックグラウンドで開始に成功する場合があり、そのときは結果が返りません ―― `--wait` は回答ではなく、追跡なしの引き継ぎだったと報告し、結果を待つ呼び出しは、その追跡なしの状態を読み取った場合に exit 3（引き継ぎのみ、結果なし）で終わります。古いバックグラウンド対応ビルドでも同様です。なお、通常の `shelly closepaw "<ゴール>"` は、引き継ぎが成功した場合も（フォールバックが通知を出すだけの場合も、実行側は引き継ぎ済みと報告し、コマンドは `notified` の応答で exit 0 になり、表示するのはそのコードではなく人間可読のメッセージです。ただし、その応答が意味するのは通知が出されたことだけです。ClosePaw はすでに動いている場合もあり（元のブロードキャストが、応答のタイムアウト前に作業を開始していた場合）、タップ後の再試行が成功すれば後から開始する場合も、再試行が失敗したり期限切れになったりして開始しない場合もあります）、要求が承認待ち（`approval-required`）として受け付けられた場合も exit 0 で終わります（この場合も表示はコードではなく応答のメッセージです。Shelly が要求をキューに入れた時点では、ClosePaw はまだ開始しておらず、スマホでの承認が必要でした。その `approval-required` の応答はその後に生成され、コマンドに exit 0 をもたらすのは、その応答をコマンドが受け取ることです）。*ChatGPT → `shelly closepaw --wait` → バックグラウンド実行 → 結果、の経路は実機検証済み（Galaxy Z Fold6、N=1、[ステータス](#ステータス)参照）。* 当時のビルドについての注意: v0.1.0-4 世代のビルドは仮想ディスプレイを Shizuku 経由で動かし、開始の可否も Shizuku で判定していました。現行ビルドの開始判定は ClosePaw の組み込み adb チャネル側で行います。仮想ディスプレイ自体は今も Shizuku 経由で、現行ビルドは Shizuku サーバーが停止したら、そのサーバーを自動で再起動します。Shelly 側には、ネイティブ診断とそのローカライズ済み UI 文面に、Shizuku の起動を促す古い失敗文面が残っています。現在の readiness の仕組みより前の文面で、修正待ちです。

そもそもリクエストが曖昧すぎて動きようがない場合――目的語もドメインもない「なんか手伝って」のような場合――Shelly は空のタスクでエージェントを登録したりせず、いつ動かすかを聞く*前に*、実際に何をしてほしいのかを尋ねます。

**正直な注意点:** 無人での発火は Android のバックグラウンド制限に依存し、これはメーカーによって差があります（Samsung / Xiaomi / Oppo / OnePlus のバッテリー凍結機能）。Shelly は上に挙げた Android の最優先アラームパスを使い、実行漏れも表に出しますが、あらゆる端末での発火を*保証*することはできません。バッテリー最適化の除外を許可したうえで、エージェントの実行ビューを確認してください。

### 外部エージェントと MCP

Shelly は、スマホの上で動くローカルファーストの実行と同意のレイヤーです。任意の MCP クライアント――デスクトップのコーディングエージェント、個人の AI エージェント、その他のツール――が bearer トークンで Shelly の MCP サーバーに接続し、登録済みのエージェントの実行を Shelly に頼みます。同意の権限はクライアントではなく Shelly にあり、実行は端末上で行われます（各エージェントに設定されたモデルプロバイダを呼び出します）。

**ツール。** サーバーは既定で OFF です（Settings → Agents → **MCP Server**）。

| グループ | ツール | スイッチ |
|---|---|---|
| 読み取り専用 | `device_status`、`list_agents`、`list_repos`、`git_status`、`read_agent_audit`、`read_article_history`、`list_drafts`、`read_draft`、`read_chat_requests`、`read_residency` | サーバー自体のほかに無し |
| 読み取り専用 | `read_terminal_output` | "MCP: Allow reading terminal output" |
| 読み取り専用 | `read_logs`、`get_settings`（秘密情報は返しません） | "MCP: Allow diagnostics (logs, settings)" |
| 型付き操作 | `run_agent`、`get_run_result`、`put_stream_feed`、`service_control`、`request_pipeline_refire`、`list_launcher_submissions`、`get_launcher_submission`、`mark_launcher_submission_consumed` | "MCP: Allow typed operations (run agents)" |
| 持ち主の承認が要る書き込み | `stage_install`、`update_delivery_script`、`update_pipeline_config`、`apply_staged_env_secret` | 呼び出しのたびにスマホで確認（常に許可の対象外） |
| 生 | `run_command`、`write_file` | "MCP: Allow exec/write (dangerous)" |

`run_agent` は登録済みエージェントの実行を 1 回開始し、実行ハンドルを即座に返します。`get_run_result` はその状態と出力をポーリングします。生のツールは性質が違います: `run_command` / `write_file` の呼び出しは毎回スマホでの承認タップが必要で、ルール（常に許可）による事前承認は決してできません。唯一の例外は、後述の持ち主が入れる 2 つのスイッチです。

**同意のはしご。** ルールに一致せず、なお手動の判断が必要な `run_agent` の呼び出しは、スマホの上で決まります: 前景では承認ダイアログが出て、Shelly が背面にある間に届いて、なお手動の判断が必要な呼び出しは、保留されずに拒否されます。型付き操作の判定は Shelly のネイティブ層が行うため、ルールに一致した実行・持ち主が入れたスイッチ・パイプライン設定の更新は、アプリが背面にあっても進みます（アプリの前面を開いておく必要はありません）。**「すべての承認を省略」** がオンのときは、対象になる `run_agent` の呼び出しは、ルールなしで 1 回だけ自動的に許可されます。ダイアログで **Always allow**（常に許可）を選ぶと、クライアント（トークン）× 操作 × 対象の単位の「常に許可」ルールができます（例: このトークンはこのエージェントを実行してよい）。

- ルールは Settings → **MCP: always allowed** に一覧され、個別にも、全部まとめても取り消せます。設定からは追加できません。
- MCP トークンを再生成すると、ルールはすべて消えます。
- ルールはエージェント定義に束縛されます: プロンプト・ツール・アクション・実行設定を編集すると、ダイアログが戻ります。
- **アクションの実行権限**を担うルールは、検証済みの安全設定の内容にも束縛されます。エージェント定義と安全設定のどちらかが変われば――緩める変更でも――ルールは一致しなくなり、実行は聞き直しに落ちます（fail-closed）。
- ルールが一致すると、実行は宣言済みアクションを含めてバックグラウンドでヘッドレスに実行され、実行ごとのダイアログは出ません。アクションはそれぞれの実行時ゲート（安全設定の deny / draft-only / ask ルール、CRITICAL コマンド、出力先のルート）はそのまま通りますし、画面依存のアクションの制限も従来どおりです。*実機検証済み（Galaxy Z Fold6、N=1）。*

契約と制限: [docs/mcp-agent-action-consent.md](docs/mcp-agent-action-consent.md)。各部分の止め方: [docs/revoke-access.ja.md](./docs/revoke-access.ja.md)。

**持ち主だけが入れる承認スイッチ。** Settings の 2 つのスイッチで、承認タップを省けます。入れられるのは Settings 画面からだけで、リモートからもチャットからも入れられません。状態は Keystore の HMAC で保護してネイティブ側に保存されます。

- **「MCP: 承認なしで実行」** ―― `run_command` / `write_file` が承認ポップアップなしで実行されます。実行するのは Shelly 自身（ネイティブ経路）で、Shelly がバックグラウンドにあるときも、画面ロック中も動きます。
- **「すべての承認を省略（危険）」** ―― エージェントと MCP の承認プロンプトを、表示せずに「許可」で答えます。対象は、アプリから開始した実行の CLI ステップのプロンプト、実行ごとのアクション（下書き保存・通知・Webhook・API 呼び出し・SNS 投稿・CLI コマンド・アプリ intent）、`@agent` 登録の確認、MCP の `run_command` / `write_file` / `run_agent` です。オンにすると**「MCP: 承認なしで実行」**も一緒にオンになります。CLI ステップと実行ごとのアクションの自動許可は、ログ行と、エージェントのチャットの「すべての承認を省略」の行に残ります。MCP `run_agent` の 1 回限りの自動許可はログにのみ記録され、ネイティブの `run_command` / `write_file` は監査イベントとして記録されます。両方のスイッチ、バックグラウンド・画面ロック中のネイティブ実行、スイッチ下でのゲート拒否、STOP-ALL による解除は、実機で確認済みです（Galaxy Z Fold6、N=1）。

どちらのスイッチでも、拒否されるもの・確認されるものは変わりません: 安全ゲートが拒否するもの（CRITICAL コマンド、エージェント定義や安全設定ファイルの変更、持ち主自身の deny / draft-only ルール）、秘密を読むコマンドや Shelly 自身の設定・鍵を指すコマンド、MCP 越しに作成・変更されたエージェント、Web ページ・URL・通知・画面・DM を読むエージェント（プロンプトインジェクション対策）、無人実行の中での承認（通知起点・スケジュールなど）は自動許可されることはありません、`shelly agent add` の依頼、ClosePaw・DM・ブラウザ操作、古くなった依頼。STOP-ALL は両方のスイッチを OFF にし、STOP-ALL を解除しても再びオンにはなりません（入れ直しは Settings での操作です）。MCP トークンを再生成した場合も OFF になります。ネイティブ経路でも入口の印（ingress taint）は変わりません: 同じゲートのコードが判定し、MCP 由来の制限は下流でそのまま効きます。生のツールに「常に許可」ルールが付くことはありません。

**stream feed（`put_stream_feed`、実機未検証）。** ランチャーアプリに不透明な「stream feed」（v1）を渡す型付き操作です。MCP クライアントが feed 文書とその SHA-256・バイト数を送り、Shelly はランチャー専用として保存します（`$HOME` の外のアプリ専用領域。エージェント・プロンプト・ログ・チャットには一切流しません）。上限は 48 KiB で、超過や形式不正は切り詰めずに拒否し、直近の正常な feed を残します。内容は外部（メールや SNS）由来なので常に信頼できない入力として扱い、**「すべての承認を省略」の対象外**です。無人での更新は、この操作専用のクライアント別の常に許可ルールだけで行えます（最初の承認ダイアログで **Always allow** をタップして作成し、**MCP: always allowed** から取り消せます）。

**持ち主の承認が要る書き込み。** 端末自体を変える型付き操作が 4 つあります: `stage_install`（ステージされた APK のインストール）、`update_delivery_script`（記事配信サービスのスクリプト差し替え）、`update_pipeline_config`（記事パイプライン定義の差し替えと、影響するエージェントの再構築）、`apply_staged_env_secret`（ステージされた秘密をエージェントの `.env` に配置）。いずれも呼び出しのたびにスマホで確認し、常に許可ルールは付きません。秘密の配置は「すべての承認を省略」の対象外です。秘密の値そのものは呼び出し側が渡しません: `apply_staged_env_secret` では、呼び出し側はキーの名前と、ステージされたファイルの SHA-256 とバイト数だけを指定し、Shelly がそのファイルを自分で読み取って書き込み、後からファイルに触れずに配置を再検証することもできます。`update_pipeline_config` は新しい定義の検証と準備を、アプリが使うのと同じルール表でネイティブに行い、パイプライン定義の編集でそのパイプラインの Web 検索オプトインが外れるのは、調査のフィンガープリントが変わった場合だけになりました（実質的な変更は、更新の承認ダイアログで再同意します）。パイプラインのステップ指示は各 500 コードポイントまで（執筆ステップは 900 まで）です。

**入口の印（ingress taint）。** MCP 越しに届いた実行は、外部由来として印が付きます。印の付いた実行は制限されます: 書き込み・宣言済みアクション・外部送信は、一致するルールが実行権限を担っていない限り拒否され、印の付いた実行が無人の一括承認を受けることは決してありません。**STOP-ALL はすべての事前承認の仕組みに優先します**――ルール、下記の ClosePaw スイッチ、下書きの事前承認もです。

**可用性。** MCP サーバーが ON のときは、再起動のあと自動で起動します。先にアプリを開く必要はありません。

**ClosePaw という手。** [ClosePaw](https://github.com/imoonkey/closepaw) は、背面の仮想ディスプレイで他のアプリの画面を操作する別のアプリです（上の [ClosePaw への引き継ぎ](#自律エージェント) 参照）。接続の形は 2 つあります:

- **Shelly が ClosePaw にゴールを引き継ぐ** ―― ターミナルからの `shelly closepaw "<ゴール>"`、またはエージェント内の ClosePaw ステップ。事前承認スイッチ **Run ClosePaw without approval**（ClosePaw を承認なしで実行）を ON にすると、これらの引き継ぎは実行ごとの承認なしで動きます。ON にできるのは持ち主だけで、Shelly 自身のチャットで武装フレーズ（"run ClosePaw without approval"）を打ったときだけです。設定からは OFF にすることしかできません。ON の間も STOP-ALL は引き続きブロックし、エージェント引き継ぎの出所確認は変わりません。
- **MCP クライアントが ClosePaw に直接ゴールを送る** ―― ClosePaw は自身のトークンで守られた MCP エンドポイントも公開していて、結果は同じように呼び出し元へ返ります。

**下書きの事前承認。** 下書きだけの宛先（note、Substack）については、持ち主が Shelly の AI ペインで指示を打つことで、宛先ごとに事前承認を ON にできます――例えば "save drafts to note and Substack without approval"。ON になった宛先のキュー済み下書きは、宛先ごとの確認と 1 日の上限（既定 5 件）のもとで、タップなしに保存されます。"stop saving drafts without approval" か設定のトグルで OFF になります。

**接続性ガーディアン。** オプトインの設定自動化（**Wi-Fi-linked autopilot**、既定 OFF）が、この連携への到達可能性を保つのを助けます。Wi-Fi が接続するとワイヤレスデバッグを ON にし、Tailscale が切れていて事前承認がオンなら接続します。Wi-Fi が切れて約 45 秒たつと、Tailscale は接続したままワイヤレスデバッグを OFF にするので、MCP サーバーにはモバイルデータでも届き続けます。初回だけ `WRITE_SECURE_SETTINGS` の付与が必要です。

### ランチャー連携（Launcher ingress）

*提出ストアと、前景への承認の引き渡しは実機検証済み（Galaxy Z Fold6、N=1）。ランチャー連携全体は引き続き実験的です。* インストールした 1 つのランチャーアプリから、入力した指示を Shelly に送り、上記の stream feed を読めるようにする任意の機能です。

- **プロバイダ。** Shelly は authority `<applicationId>.ingress` の ContentProvider を公開し、メソッドは `submit_instruction` と `get_stream_feed` の 2 つです。Android の権限は要求せず、呼び出し元は Shelly 自身が確認します。
- **呼び出し元の確認。** 呼び出し元は Binder UID から取り、ちょうど 1 つのパッケージで、そのパッケージ名と署名証明書の SHA-256 ピンが Settings → **ランチャー連携** であなたが入力した内容と一致する必要があります。既定では何も同梱されず、ランチャーを登録するまで呼び出しはすべて拒否されます。
- **受け付けた指示は記録するだけ。** 受理した指示は提出記録（受理済み、または通常の承認ルールの下で承認待ち）として保存されます。この段階では転送も実行もしません。MCP クライアントからは、提出の一覧・読み取り・消費済みの記録ができます（`list_launcher_submissions`、`get_launcher_submission`、`mark_launcher_submission_consumed`）。ランチャー連携から生じた承認は、他の書き込み承認と同じく前景へ引き渡されます。
- **任意の免除。**「ランチャーの入力を自分の入力として扱う」（既定オフ）をオンにすると、ランチャーで入力した指示の本文だけは自分の入力として扱われ、「常に許可」ルールでタップなしに通せます。免除は現在のピン集合に束縛され（パッケージやピンを変えるとオフに戻ります）、対象は指示の本文のみ、しかも人が打つ速度のときだけです。追加フィールドや短時間の連続送信は信頼できない入力のままで、承認が必要です。
- **`hayato://chat/<slug>` リンク**（端末上で入力した表にある slug のみ）は、エージェントが読み取り専用ツール `read_chat_requests` で読めるようキューに積むだけです。リンクを理由に Shelly が何かを実行・承認・開くことはありません。

止め方: [docs/revoke-access.ja.md](docs/revoke-access.ja.md)。

### エージェントのロール

ロールは再利用できる作業役の定義です。名前、エンジン（Codex CLI、Claude Code、ローカル LLM、API プロバイダー）、指示、ワークスペース、「承認なしで実行」のレベルを持ちます。ロールの作成・変更・一覧・削除は普通のチャットで行い、変更内容は復唱され、あなたが OK と打ったときだけ保存されます。

```
Claude Codeでコードのバグとセキュリティの問題を重大度つきで洗い出すレビュー役を作って
Codexを使う実装役というロールを作って。ワークスペースの中で動くコードを書いて構文チェックまでする
ローカルLLMで2つの実装を比べて良い方を選ぶ審査役を作って
@agent Right now, build a brick breaker game in ~/demo
@agent 今すぐ、~/demoで2つの実装役にブロック崩しゲームを作らせて競わせて
```

- ツールを指定していない `@agent` の依頼は登録済みのロールに割り当てられ、確認文に `[ロール · エンジン]` の行として表示されます。使わないときは「ロールなしで」と言うか、ツールを自分で指定してください。
- 実装役のあとにレビュー役が続く場合は、実装 → レビュー → 修正を最大 2 往復し、レビューが `VERDICT: PASS` と答えた時点で打ち切ります。
- 「競わせて」/ "both ... and compare" では 2〜3 の実装役が並列に、それぞれ別のフォルダ（`~/demo/a`、`~/demo/b`）で作業し、審査役がエンジン名もロール名も伏せた「Candidate A/B」として比べます。
- MONITOR は各チャンネルをロール名で表示します（2 往復目は `REVIEWER·R2` など）。「ロール一覧」で確認できます。Antigravity はロールのエンジンにできません。
- ロールは `~/.shelly/agents/roles.json` に保存され、Keystore で守られたストレージにあるハッシュで封印されます（ファイルが書き換わるとリセットするまでロールは無効）。レベルはそのストレージにだけ保存され、エージェントには割り当てられたロールのうち最も低いレベルが使われます。

**承認なしで実行** はエージェントごとの設定で、既定は OFF、効くのは有人実行だけです。*標準* は場所を問わない純粋な読み取り、エージェントのワークスペース内への書き込み、エージェントの `draft` / `notify` のアクション承認を自動で許可します（command-safety が CRITICAL / HIGH と判定したコマンドは対象外）。*すべて* ——チャットで「すべて承認なしで実行」と打ったときだけ、Web・URL・通知の入力を読むエージェントには適用されない——は、ワークスペース・ホーム・`$TMPDIR`・`/tmp` でのファイルの作成・編集・移動・削除（そこでの `rm -rf` を含む。隠しフォルダ・鍵・`.env` 系は除く）と、読み取り専用の構文チェック（`node --check`、`python3 -m py_compile`、`bash -n`）も許可します。どちらのレベルでも、スクリプトの実行、ネットワーク、秘密情報、Shelly 自身のランタイムのパス、リンクを作る操作は人に聞き、外部送信や投稿も人に聞きます。無人実行では自動許可は一切せず、自動許可した内容はエージェントのチャットに残ります。依頼文のパスが 1 つのフォルダにまとまる場合（例: `~/demo/a.html` と `~/demo/b.html`）は、そのフォルダがエージェントのワークスペースになり、確認文に表示されます。

### 学習ループ

エージェント登録は決まりきったフォームではありません。依頼が曖昧なとき、固定パイプラインではなく**LLM自身が**会話の続きを自分の言葉で主導し、1問ずつ聞き返し、十分な情報が集まったと判断したときだけ最終登録を提案します（**LLM-Led Agent Registration**、デフォルトON、設定 → Agents でトグル可能。設定済みならまず高速なクラウドプロバイダを試し、次にオンデバイスモデル、それも届かなければShellyの固定の1問ずつの質問へ――何もかも繋がらなくても会話が行き詰まらず段階的に降格する設計です）。複数の手順に分かれる依頼（「調べて→要約して→投稿して」）は、1本のpromptに潰されず、決定論的な登録が使うのと同じオーケストレーションエンジンで実際のチェーンとして登録されます。モデルが提案する値は、どの経路であっても必ず独立に再検証されます: スケジュール表現は他の全経路と同じ決定論的cronロジックで再パースされ、投稿先は実際に登録済みの接続先としか一致せず、webhook URLやシェルコマンドはその会話であなた自身が実際にタイプした文字列と一字一句完全に一致する場合にしか採用されません――モデルが考え出したものは決して採用されません。人間による最終確認タップは、どの経路で作られた下書きであっても一切省略されません。

エージェントはサーバー無しで、使うたびにオンデバイスで賢くなっていきます:

- **スキル蒸留** — 実行が成功すると、Shellyはそれを再利用可能な「スキルレシピ」(markdownファイル、特定のエージェントに紐付かないGLOBALな存在)として蒸留し、保存するかどうかを尋ねます。後で似たタスクが来たときは、ゼロから解くのではなくこのレシピが呼び出されて再利用されます。無断で保存されることはなく、保存内容は必ず表示されます。
- **ティーチモード** — `shelly teach start fix-config` を実行し、ターミナルで手作業をして、`shelly teach stop`。Shelly は実行したものを保存済みのワークフロースクリプトに変換します。成功したコマンドと `cd` は残し、失敗した試行や秘密情報らしき行は落とし、LLM による書き換えは実際に実行したプログラムに接地させます。クラウドプロバイダを許可しない限り、変換は端末上の LLM で完結します。`shelly workflow run fix-config` で、すべてのステップを表示しながら現在のターミナルで再生します。
- **スキルカタログ** — Sidebarの **Browse Catalog** からShelly公式の配布スキルレシピを取得し、ダウンロードを検証したうえで、ローカル取り込みと同じ隔離・レビュー経路へ追加できます。利用可否は公開済みの`skills-catalog-latest`リリースに依存します。
- **永続メモリ** — エージェントは実行をまたいで小さな事実を書き込み・想起できます(「〜を覚えておいて」)。エージェント別の書き込みは既定で暗号化されたMEMORY-001ストアを使い、旧markdown/Obsidian経路はフォールバックとして残っています。共有`_global`の書き込みは現在も旧経路です。保存状態の制約は[プライバシー](#プライバシー)を参照してください。

### コンパニオン

<p align="center">
  <img src="docs/images/memory-workbench.png" alt="Case File テーマの Shelly の Memory Workbench ペイン — コンパニオンが自分で書いた日誌のエントリと、全エージェントで共有するノートが、それぞれ編集・削除ボタン付きで並んでいる" width="420">
  <img src="docs/images/carry-forward.png" alt="会話の途中でGroqへ切り替えたコンパニオン会話 — 「Switched to Groq — I brought our conversation along.」という通知が出て、Groqの次の返信は既に切替前の文脈を踏まえている" width="420">
</p>

Shellyは自分専用の日誌をつけています。ペインがその会話から切り替わるたびに、自分自身のために要約を書き残し、あなたが覚えておいてと頼んだことはコンパニオン自身とすべてのバックグラウンドエージェントに想起されます——その全てを**Settings → Companion Memory** または **Memory Workbench** ペインから閲覧・編集・削除できます。登録済みのエージェントが1つも無い段階でも到達可能です。会話の途中でペインを明示的なプロバイダーへ切り替えても、Shellyは直近のメッセージを一緒に運ぶので、新しいプロバイダーは最初の返信からもうそのスレッドの文脈を踏まえています——同じコンパニオンが、別の脳で考えているだけです。

### Scouter ウィジェット

<p align="center">
  <img src="docs/images/scouter-widget.jpg" alt="登録済みエージェントと次回実行時刻、ワンタップの RUN / ASK ボタンを表示する Shelly の Scouter ウィジェット" width="500">
</p>

Scouter は Shelly のホーム画面エージェント起動パッド兼ヘルス一覧です。直近実行予定の
エージェント最大3件（名前・前回実行のステータスグリフ・次回発火時刻）を表示し、アプリを開かずに
実行したり、ASK 経由で新規登録したりできます。以前のバージョンはライブの Codex セッション HUD
（状態 / DOING 行・トークン / コンテキスト / レートリミットのセル・ローカル LLM の健全性行）と、
フォアグラウンドの Codex PTY に直接書き込む Allow / Deny・番号選択のピルも搭載していましたが、
2026-07-18 の再設計でウィジェットを「ランチャー」に絞るため意図的に削除されました。承認や選択は
引き続き Codex の通知チャンネルとアプリ内の Agent Chat ペイン（[docs/FEATURES.ja.md](docs/FEATURES.ja.md)参照）から行えます。

[docs/FEATURES.ja.md](docs/FEATURES.ja.md)に、機能ごとの詳細な内訳(Scouterウィジェット内部、レイアウトシステム、ペインをまたぐ知能、Agent Chat、AI Edit、ターミナルの拡張、AIペイン、ブラウザペイン、ファイルツリー、プレビューペイン、サイドバー、コマンドパレット、テーマとフォント、Git連携、設定/APIキー/バックグラウンドエージェント)をまとめています。

### Codex ランタイム

<p align="center">
  <img src="docs/images/codex-terminal.png" alt="Android上のShellyのターミナルペインでネイティブに動くOpenAI Codex CLIが、hello.jsを作成してNode.jsで実行している" width="700">
</p>

- **ネイティブランタイム** — npm の `@openai/codex` パッケージは JS ディスパッチャ側の話の一部にすぎません。リリース APK には Termux 公式パッケージの Android ネイティブ版 `codex` が `codex_tui` として同梱され（`.ci-versions/` に固定、CI が Termux の署名付き apt index で検証）、ランタイム更新も同じ形のものを `~/.shelly-runtime/codex/current` にインストールします。
- **管理された昇格** — 新しいランタイム候補は、ダウンロード・SHA-256 検証・展開・実行可能性チェック・`codex_tui --version` / `codex_tui exec --help` のスモークチェックをすべて通ってから初めて昇格します。
- **修復 / リセットのパス** — アプリデータ側のランタイムが壊れている、あるいは不要な場合は、Updates UI から最新のランタイムリリースで修復するか、APK 同梱の Codex ランタイムにリセットできます。
- **リモート操作（Experimental）** — `shelly codex pair` は Codex 公式の `codex remote-control` をターミナルのタブでホストし、ChatGPT アプリの Codex に入力する短時間有効のペアリングコードを表示します。`shelly codex code` で新しいコードを表示します。ChatGPT のサインインが必要です（API キーは非対応）。ペアリングとアプリからのコマンド実行は実機で検証済みです。
  - **プロジェクト** — ChatGPT アプリが開けるのは Codex が信頼しているフォルダだけです（それ以外では、プロジェクトの信頼設定を確認できないと報告されます）。`shelly codex pair` は信頼済みのプロジェクトを一覧表示し、`shelly codex trust <dir>` で追加します。書き込むのは Codex 自身の信頼確認が書くのと同じ `[projects."<realpath>"] trust_level = "trusted"` のエントリです（フォルダの中で一度 `codex` を実行して確認を承認しても同じ）。`/`、ストレージのルート、Shelly のホーム自体とその親は拒否します。共有ストレージ（`/sdcard`、`/storage`）上のフォルダには `--yes` も必要です。`shelly codex untrust <dir>` で信頼済みエントリを外せます。
  - **ホスト名** — アプリには端末が `localhost` ではなく `Shelly (<機種>)` と表示されます。別の名前にするには `SHELLY_CODEX_HOST_NAME` を設定してください（63 バイトまで）。Codex にはこの名前の設定が無いため、Shelly の exec ラッパーが `gethostname()` 経由で渡します。これは Codex のプロセス自身の中だけで、Codex が実行するコマンドには本来のホスト名が見えます。
  - **ChatGPT に頼んでエージェントを登録** — ChatGPT アプリの Codex で、たとえば *Run: `shelly agent add "毎朝8時にAIニュースを調べてブリーフィングにまとめて"`* と頼みます。Shelly は通常の `@agent` フローでエージェントの下書きを作り、Codex が要約（名前、スケジュール、ステップ、スマホ上で ClosePaw が担う部分）と、リクエスト id、短い定義ハッシュを表示します。承認は 3 通り: Shelly のチャットで OK と返信する、Shelly の通知の **Approve** をタップする（端末のロック解除が必要、Android 12 以降）、または ChatGPT に `shelly agent confirm <requestId> <hash>` を実行させる。通知の **Approve** アクションと ChatGPT からの確認という2つのリモートな方法には、下書きが承認可能でスケジュールが発火可能であることが必要です。Shelly 内での承認にはその前提はなく、レビューのみの下書き（通知に **Approve** アクションは付きません）も、手動専用の下書きも、確認カード経由で Shelly 内で承認できます。ただし、信頼済み ClosePaw ビルドをインストールしている間は、ClosePaw を含む下書きを ChatGPT から確認することはできず、スマホでの承認のみになります（Settings → *Approve Agents from ChatGPT*、既定 ON。ハッシュがあなたの見た要約そのものに承認を結び付けます）。（confirm は Shelly が前面にあるときに実行してください。バックグラウンドではキューに入らず background エラーが即座に返ります。Shelly を開いて再実行してください。）AI 自身がそのコマンドを実行できてしまうため、ChatGPT からの承認はすべてまずチャットに記録し、その後、通知が有効な場合はスマホへの通知も試みます（通知が有効でも投稿に失敗する場合があります）。投稿された通知には、Shelly がそのエージェントを特定できた場合に限り、ワンタップで無効にできるボタンが付きます。投稿・webhook・コマンド・API 呼び出し・ブラウザ操作・自律モード・通知トリガーを含むプランは Shelly 自身でしか承認できません。元の依頼文に認識可能な UI 操作の文言があり（「LINEで自分に送って」、"open Spotify and play …"。ルーターは依頼文自体から文言を検出するため、解析されたステップの中に一致するものがなくても、解析されたステップ自体がなくても ClosePaw のアクションを作れます）、[ClosePaw](https://github.com/imoonkey/closepaw) がインストールされていて、そのアクションが下書きか通知で、複数のアクションを束ねていない場合は、そのアクションが ClosePaw に渡され、要約にもそう書かれます。スマホで承認し（チャットの返信、通知、またはカード）、登録が成功し（確認済みの下書きから、それが作った特定のエージェントが解決され）、整形済みのゴールが空でなく、封印そのものの保存も成功し、承認済みの下書きと登録されたエージェントのそれぞれに ClosePaw のアクションがちょうど1つだけ含まれ、登録されたエージェントの ClosePaw ゴール（整形済みのもの）と、正確なプロンプト・順序付き指示文面が承認済みの下書きと一致し、かつ以後の実行では、実行が対象として有効でアクティブな状態にあり、その実行で一度きりの引き継ぎ枠が残っていて、解決されたゴールが一致し、ポリシーが自動受け入れを妨げていない場合は、定義が封印済みのものと一致している間、以後の実行でもその ClosePaw のステップは承認済みになります。比較対象の値を変える編集をすると封印は一致しなくなり、一致する定義に戻せば、保持された封印が再び使えるようになります。封印そのものが消えるのは、取り消された場合か、そのエージェントについて新しい封印に置き換えられた場合か、保存される封印が上限の200件を超えて古いものから破棄された場合だけです。取り消しや上限による破棄では、エージェントに封印が残らないこともあります。ワンタップ無効化は、ChatGPT からの確認の後に投稿される監査通知で、Shelly がそのエージェントを特定できた場合に提示されるアクションです。その確認経路では封印は作られません。タップが効くのは、ハンドラーがメモリ内に有効で期限切れでない nonce を保持している場合だけです。まずエージェントの無効化が行われ、それが成功した後に初めて、そのエージェントの既存の封印（スマホでの承認で得たものも含む）の取り消しが、定義の編集なしで試みられます。その取り消しはベストエフォートであり、エラーは表面化しません。ただし、ステップが事前承認されていても、ポリシーエンジンがアクション承認の段階で拒否（deny）または下書きのみ（draft_only）と判定すれば、通常は Review の確認なしに自動で却下されます（ただし、その却下の記録に失敗した場合は、自動受け入れは妨げられたまま人による Review に回ります）。また、MCP 経由で作成または変更されたエージェントは、その入口汚染（ingress taint）のため、ポリシーやどちらのバイパスよりも先に、確認なしでそのアクションが却下されます。Shelly はその却下の記録を試みますが、記録できない場合、その要求は却下されずタイムアウトするに任されます。こうした却下の動作はアプリ内の承認ハンドラーのもので、ヘッドレスの承認ハンドラーしか使えない場合、ClosePaw の引き継ぎ要求は回答されず、Review の確認も却下の記録もないままタイムアウトすることがあります。ChatGPT からの confirm ではこの事前承認は設定されません。確認カードの編集がこの事前承認を妨げるのは、その編集が比較対象の値（ゴール・プロンプト・ステップ文面）のいずれかを変えた場合だけで、それらを変えない編集なら封印はそのまま付きます。ただし、スマホでの登録が成功し、整形済みのゴールが空でなく、封印そのものの保存も成功すること、そして ClosePaw のアクションが1つのままであることも条件で、それを取り除いたり重複させたりすると比較は失敗します。結果は `shelly agent list` で Codex から確認できます。Shelly がバックグラウンドのときも依頼はキューに入り、通知を出せる場合（通知が有効で許可されている場合）は「Codex から新しいエージェントの依頼 — タップして確認」の通知が出ます。
  - **バックグラウンド** — `shelly codex pair --background` は、タブを閉じたあともホストを動かし続けます。`shelly codex status` で確認、`shelly codex stop` で停止します。
  - **ChatGPT との接続を維持** — Settings → Codex Login で、ホストを Shelly のフォアグラウンドサービスの中で動かし続けられます。アプリの再起動・更新・端末の再起動・ネットワークの切り替えのあとも、ChatGPT が自分で再接続します。オンにできるのは Settings だけで、シェルからはオフ（`shelly codex autostart off`）と確認（`shelly codex autostart status`）しかできません。Disconnect、STOP-ALL、または通知がオフになると止まります。*アプリ内アップデート後の再接続は実機検証済みです。*
  - **サインアウト** — Settings → Codex Login → **Sign out of Codex** は、先にリモート操作を止めてから `codex logout` を実行します。

---

## ステータス

日付・デバイス・証跡付きの全領域の検証ログ: **[docs/STATUS.ja.md](docs/STATUS.ja.md)**。コアターミナル・レイアウト・AI Edit・エージェント登録の各パスは広く出荷済みで、複数回にわたり実機で再検証されています。以下は、何かに依存する前に特に知っておく価値のある項目です。

| 領域 | 状態 |
|---|---|
| MCP のアクション事前許可 | ✅ 一致した「常に許可」ルールがアクションの実行権限を担います: ルールに一致した実行は、宣言済みアクションを含め、バックグラウンドでヘッドレスに実行されます（各アクションは実行時ゲートの対象のまま）。新しい同意はエージェント定義と検証済み安全設定に束縛し、旧ルールはダイアログの省略のみ。実機検証済み（Galaxy Z Fold6、N=1）。[仕様と制限](docs/mcp-agent-action-consent.md)。 |
| MCP の管理対象サービス | `service_control` と `read_residency` の対象は `article-delivery`。Council アプリは facade と executor をアプリ内で稼働させており、Shelly 側に council-executor サービスはもうありません。 |
| 管理サービスの自動復旧 ―― アプリ更新やプロセス終了で死んだ対象サービスを、常駐ティックの照合でアプリを開かずに再起動 | ✅ 実機検証済み（Galaxy Z Fold6、N=1、2026-12-03: 再インストール後の kill→復活ドリル 2 回） |
| MCP の承認スイッチ — 持ち主が入れる（Settings のみ）、画面ロック中も含むヘッドレスの生ツール実行 | ✅ `run_command` / `write_file` がポップアップなしでネイティブ実行（バックグラウンド・画面ロック中も含む）。スイッチ下でも安全ゲートは拒否し、STOP-ALL で両スイッチが OFF。実機で確認済み（Galaxy Z Fold6、N=1）、2026-11-19。 |
| コアターミナル — ネイティブPTY、マルチペインレイアウト、AI Editのゴールデンパス、FileTree/git、コマンドパレット | ✅ 出荷済み、広く実機検証済み |
| バックグラウンド/自律エージェント — `@agent`登録 → AlarmManagerによる無人発火 → 通知 | ✅ 結線済み。無人発火はZ Fold6(N=1)で端から端まで実機確認済み |
| サブエージェントのファンアウト(`parallelGroup`) — 分離されたブランチコンテキスト、無人での並行ディスパッチ | ✅ 2026-08-17に実際の3ブランチ並行AlarmManager発火で実機検証済み |
| Nacre Bridge — 著者自身のNacre IMEとのライブ端末コンテキスト共有、Nacre側のDev Mode | ✅ 2026-08-31に実機検証済み |
| エージェントのSNS投稿コネクタ — Bluesky、Discord、Slack、Telegram、Mastodon、Misskey、WordPress、X | ✅ Blueskyはライブで端から端まで検証済み |
| Ask AI — ターミナルの選択範囲を AI ペインの入力欄に引用 | ✅ 実機検証済み（Galaxy Z Fold6、N=1） |
| ティーチモード — `shelly teach start/stop` → 保存済みワークフロー → `shelly workflow run` | ✅ 実機検証済み（Galaxy Z Fold6、N=1） |
| 出典付きブリーフィングを作る多段エージェント — Perplexity の出典を引き継ぎ、出典のない主張は落とし、`## Sources` を追加 | ✅ 実機検証済み（Galaxy Z Fold6、N=1） |
| 1 回きりのスケジュール — "in 5 minutes"、"at 14:55"、「5分後に」 | ✅ 実機検証済み（Galaxy Z Fold6、N=1） |
| エージェントのチャットスレッドへの受け渡しナレーション行 | ✅ 実機検証済み（Galaxy Z Fold6、N=1） |
| キーボード / IME を考慮したペインレイアウト — 実際の IME の重なり分だけを確保 | ✅ 実機検証済み（Galaxy Z Fold6、N=1） |
| テーマのライブ切り替え — Case File ほかのプリセットを再起動なしで適用、ターミナルの配色も含む | ✅ 実機検証済み（Galaxy Z Fold6、N=1） |
| エージェントのロール — 再利用できるロール（「Claude Codeで…レビュー役を作って」）、`@agent` の依頼を自動で割り当て、実装 → レビュー → 修正（最大 2 往復）、審査役つきの「競わせて」、確認文の `[ロール · エンジン]` 行をチャットで OK、「ロールなしで」で無効化 | ✅ 実機検証済み（Galaxy Z Fold6、N=1、2026-11-02）: チャットでのロール作成、ツール指定なしの依頼が実装役（Codex）→ レビュー役（Claude Code）に割り当てられ REVISE → 修正 → PASS の 1 往復、`cli=2` の競わせる実行をローカル LLM の審査役が両候補のファイルを読んで判定（`WINNER: B`）、枝ごとに別フォルダ（`a/`、`b/`） |
| CLI ステップの並列実行 — 1 回の有人実行の中で Codex と Claude Code のステップを同時に実行（CLI ワーカーは最大 2、エンジンごとに 1） | ✅ 実機検証済み（Galaxy Z Fold6、N=1、2026-11-01）: `cli=2`、実行後にワーカーのプロセスが残らない |
| エージェントのワーカーとしての Claude Code — 公式の linux-arm64 glibc バイナリを `~/.shelly-runtime/claude-glibc/` に配置、ツール呼び出しはすべて Codex と同じゲートを通る | ✅ 並列ワーカーとして実機で動作（Galaxy Z Fold6、N=1） |
| 承認なしで実行 — エージェントごとに OFF / 標準 / すべて | ✅ 「すべて」で `~/demo` での Codex / Claude Code 並列作業が実機で通った（2026-11-02） |
| MONITOR ペイン（LIVE）とホーム画面ウィジェット | ✅ ペインは 3 ブランチの並列実行で実機検証済み（2026-10-31）。ウィジェットは待機中のロール一覧と実行中の REC 表示を実機で確認済み |
| Shelly を閉じた・端末を折りたたんだ状態での有人実行 — 実行が続き、「承認なしで実行」の自動応答も動く | ✅ 実機検証済み（Galaxy Z Fold6、N=1、build 2815 / 2818）: 6 ステップのレビューループの実行が Shelly がバックグラウンドの間に完了し、MONITOR は `DONE 6/6` |
| STOP-ALL が実行中の run も止める（今後のアラームだけでなく）、RESUME で復帰 | ✅ 実機検証済み（Galaxy Z Fold6、N=1、build 2818）: 実行中の Codex ステップが 10 秒以内に終了 |
| 打って承認 — エージェントのチャットか MONITOR で OK / NO（2 件待ちなら `ok <hash>`）、有人の CLI ステップは最大 10 分待つ | ✅ 通知からの承認は実機検証済み |
| Antigravity の `agy-install` / `agy` | ✅ `agy --version` は実機で確認済み |
| 以前のバージョンが追加したサンプルエージェントを更新時に一度だけオフにする | 🟡 このビルドで追加。テストは端末外で実施、実機は未確認 |
| `claude-install`、Builds 画面からの Claude Code / Antigravity の更新 | 🟡 このビルドで追加。検証は PC 上で公式の配布物に対して実施、実機は未確認 |
| Codex リモート操作のホスト — `shelly codex pair` が公式の `codex remote-control --no-daemon` を動かし、ChatGPT アプリの Codex からこの端末を操作できる（ChatGPT サインインが必要） | 🟡 Experimental — ペアリング、コマンド実行、「ChatGPT との接続を維持」でのアプリ内アップデート後の再接続は実機検証済み |
| ローカルモデル MiniCPM5-2B | 🟡 Experimental。評価したうえで不採用: Fold6 でルーティングは Qwen3.5-2B の 100% に対し 83%、ネイティブのツール呼び出しは 88% に対し 50% |
| ChatGPT からのスマホアプリ操作 — Codex が `shelly closepaw --wait "<ゴール>"` を実行 → 持ち主がスマホで承認 → Shelly 用 ClosePaw ビルドがバックグラウンドの仮想ディスプレイで操作 → 結果が ChatGPT に返る | ✅ 実機検証済み（Galaxy Z Fold6、N=1）。例: Spotify のプレイリスト保存、Google マップのリストへの保存。長い多段のゴールはまだ不安定 |
| 追加ツールパック — `shelly install <pack>` / `--list` / `uninstall`、ビルドごとの sha256 固定、アトミックなインストール、未導入コマンドの案内 | ✅ `dev-tools` のダウンロード→展開→実行は実機検証済み（2026-08-29、Galaxy Z Fold6、N=1）。パックのツールは今も APK に同梱されているため、APK はまだ小さくなっていない |
| `shelly device` — シェルから battery / info / clipboard / notify / toast / vibrate / tts / share（Termux:API の一部を組み込み、レート制限あり、エージェントのクリップボード読み取りは要承認） | ✅ 実機検証済み（Galaxy Z Fold6、N=1、2026-11-03）: battery、info、notify（表示・置き換え・削除）、Shelly が画面に出ているときの clipboard get |
| 配布 | 🟡 GitHub Releases(`android-latest`)のみ。Playストア/F-Droidへの掲載はまだありません |

---

## 今後の予定

以下は短期のロードマップであって、現行ビルドに入っているものではありません:

- **Play ストア / F-Droid での配布** — APK の公開は GitHub Releases 経由のみで、ストアへの申請フローはまだ済んでいません
- **メーカー横断での自律エージェントの信頼性** — 無人でのスケジュール発火は Z Fold6 で観測済み（N=1）ですが、Android のバックグラウンド制限はメーカーによって異なります（Samsung / Xiaomi / Oppo / OnePlus のバッテリー凍結機能）。幅広い端末での信頼性検証と、端末の健全性 / 権限チェックリストはまだできていません
- **スニペット作成 UI** — コマンドパレットはスニペットストアの先頭 20 件を表示してターミナルにディスパッチしますが、アプリ内での作成 / インポート / 編集のフローは以前の整理で削除されました。スニペットは平文ファイルではなく Android の AsyncStorage（`store/snippet-store.ts`）に保存されており、(削除済みの)アプリ内 UI 以外での一括追加手段は現状ありません。

---

## ストーリー

### コードは自分の手では書いていません。

私は Creative Director であって、訓練を受けたエンジニアではありません。製品のコードを私が手で書くことはなく、実装は私のディレクションで AI コーディングエージェントに任せています。Shelly は Galaxy Z Fold6 を前提に設計し、Fold6 の実機で検証しています。スマホと PC の上で動く AI コーディングエージェントと会話しながら書かせ、レビューし、スマホの実機でテストして出荷しています。git では 2,830 コミット中およそ 2,200 に AI の作者・共著者の印があります（2026-11-04 時点）。残りにはどちらの印もないため、すべての行の出どころを git で証明することはできません。ターミナルの中核は Termux の Apache-2.0 コードを改変して使っています。設計の判断は私がします。AI が案を出し、私が決めます。キーストロークは私のものではありません。私が持ち込んでいるのは、「画面に何を置き、何を置かないか」についてのプロダクトの判断で、結局のところそれが仕事の大半でした。

これは成り立ちの話であって、意図的に**信頼の話ではありません**。「AI が書いた」というのは、コードを *より高い* 検証基準にさらす理由であって、下げる理由ではありません。あなたはこのアプリにシェルの実行権限と広いストレージアクセスと API キーを渡すかどうかを判断しているわけですから、「なぜ信頼できるのか」への誠実な答えは、コードのまわりにある規律です。そのすべてがこのリポジトリで監査できます:

- **「完了」の前に実機で検証する。** 実機で動くのを観測するまで機能を出荷済みにはしませんし、検証した端末が 1 台だけならそう明記します。この README の[ステータス](#ステータス)表にある N=1 の注記は、そのポリシーを公開しているものです。
- **本物のコードを実行するテスト。** エージェントパイプラインのリグレッションテストは、実際に生成されるスクリプトを本物のプロセスで走らせます――本物の bash 実行、本物の HTTP 失敗面。出荷されるものから静かに乖離しうる手書きの再実装ではありません。
- **リスクの高いマージの前に敵対的レビュー。** ネイティブ、OAuth、IPC、セキュリティ境界に関わる変更は、着地前に別エージェントによるレビューを明示的に一段挟みます。署名付き承認チャンネルと自律エージェントの実行ゲートは、専用のセキュリティレビューを通しました。
- **雰囲気ではなくエンジニアリング台帳。** [`docs/superpowers/DEFERRED.md`](docs/superpowers/DEFERRED.md) が、何が出荷済みで、何がフラグで OFF にされていて、何が壊れていると分かっているのかについての唯一の真実の情報源です。理由と優先度付きで書いてあります。この README が言葉を濁しているときは、その濁りの出どころはここです。
- **エージェントスタックは、大きな音を立てて閉じる方向に倒れるよう作ってあります。** 無人実行はローカルとクラウドのバックエンドをまたぐエスカレーションラダー（`lib/agent-escalation-ladder.ts`）を登り、品質ゲートは「やった」と宣言するだけで実際には作業していない完了を弾き、承認が必要な無人アクションは未レビューのまま走るのではなく fail-closed で止まります。

スクリーンショットに写っているキーボード？ あれも私が作りました。[Nacre](https://github.com/RYOITABASHI/Nacre) といって、Kotlin で書いた Android の IME です。これも全部 AI との会話だけで作りました。いままさに Shelly の中でそれを使って打ちながら、両方のアプリを同時に改善しています。

これはポートフォリオ用のプロジェクトではありません。私が毎日ものづくりに使っている道具です。もっと良くできるところを見つけたら、そのための issue トラッカーです。

### そもそも、なぜこれが存在するのか

モバイル開発は結局のところ普及しませんでした。スマホの計算能力が足りなかったからではなく、**入力**と**インターフェース**が「作ること」向けに設計されていなかったからです。

チャットアプリ（ChatGPT、Claude、Gemini）はコードについて*話す*ことはできても、*実行*できません。ターミナルエミュレータ（Termux）は何でも*実行*できますが、すでに開発者である人以外には冷たすぎます。

Shelly はその隙間を埋めます。AI ペインに「ポートフォリオサイトを作って」と打てば、本物のシェルがコマンドを実行し、ファイルを生成し、その結果を――それを生み出したターミナルのすぐ隣に――見せてくれます。

そして、その仕組みができてしまえば次の一歩は明らかです。見ていなくても動くようにすればいい。繰り返しのタスクを一度説明しておけば、スマホが自分のアラームで実行します。つけっぱなしのノート PC も、クラウドランナーのサブスクリプションも要りません。

### すべての設計判断が「問い」の形をしている理由

Shelly のあらゆる機能は、既存ツールへの私の不満から始まっています:

- ペイン間の仕組みは *「なんで片方のウィンドウからエラーをコピーして、もう片方に貼らなきゃいけないんだ？」*
- ネイティブターミナルは *「なんでアプリを切り替えるたびにターミナルが死ぬんだ？」*
- Codex の通知チャンネルと Agent Chat の Approve / Deny バブルは *「AI CLI が英語で承認を求めてくる。意味が分からない。」*
- VoiceChain は *「スマホのキーボードでは、思いつく速度に打鍵が追いつかない。」*
- レイアウトシステムは *「なんでブラウザとターミナルと AI を同じ画面に同時に置けないんだ？」*
- カラーテーマのプリセットは *「なんで使いやすい UI と、見ていて面白い UI のどちらかを選ばされるんだ？」*

制約はすべて、エンジニアにとっても同じくらい必要な工夫に変わりました。

### なぜネイティブなのか — WebView からの転回

初期バージョンは ttyd と WebView を使っていました。WebSocket 接続は切れる。Android の Phantom Process Killer がバックグラウンドプロセスを殺す。アプリを切り替えるたびにターミナルは死んでいました。

そこで私は AI に、全部捨ててネイティブに行けと指示しました。いまの Shelly はネイティブのターミナルエミュレータを内蔵しています――Termux 自身の `terminal-emulator` ライブラリから派生した Kotlin コードを、JNI の C レイヤー経由でアプリ所有の PTY につないだものです。TCP のターミナルサーバーなし。WebSocket の境界なし。落ちる ttyd プロセスもなし。

React Native アプリとしては珍しいアーキテクチャです。WebView でも外部ターミナルサーバーへのソケットブリッジでもなく、JNI `forkpty` によるアプリ所有の PTY を背後に持つ、組み込みのネイティブターミナルエミュレータなのですから。

### 誰のためのものか

- **自分のハードウェアの上でエージェントを動かしたい人** — 自分のアラーム、自分のキー、自分のファイルの上で動くスケジュール済みの無人タスク。シェルのトランスクリプトのレベルまで監査できます
- **Vibe Coder** — Lovable / Bolt / Replit Agent のようなものを、本物のターミナルを下に敷いた状態でスマホの上に
- **モバイルファーストの開発者** — Codex CLI ユーザーや、CLI ファーストの AI コーディングワークフローを本気でやりたい人で、本物のローカルターミナルを囲むちゃんとしたマルチペイン IDE が欲しい人
- **アイデアを持つ非エンジニア** — Shelly がすべてを翻訳します。危険な操作は実行前に説明と承認ステップとともに提示されます

---

実運用の一例です（必須の構成ではありません）。作者は Shelly の上にコーディネーター（Muse）を置き、VM 上の Claude Code と Codex に開発とレビューを任せ、Shelly がスマホで実行する形で運用しています:

<p align="center">
  <img src="docs/images/shelly-flow-ja.png" alt="連携の全体像：スマホから依頼すると Muse が交通整理し、Claude Code が開発、Codex が作業とコードレビューを担い、Shelly が端末上でコードとコマンドを実行する（「MCP: 承認なしで実行」スイッチが ON の間は run_command／write_file のタップが省略される。MCP の run_agent は別の仕組みで、対象の呼び出しに一致するルールを特定できる場合に常時許可ルールによりタップが省略され、「すべての承認を省略」が ON の間は対象の MCP の run_agent もプロンプトなしで実行される。安全ゲートの拒否は維持、STOP-ALL で承認省略の2つのスイッチ「MCP: 承認なしで実行」と「すべての承認を省略」を OFF）。画面操作は別アプリの ClosePaw に委譲し、登録エージェントをスケジュールで無人実行する。Shelly 側のエージェント構成は有料 API を使わず、各 AI のサブスクリプションと無料枠で連携する（ClosePaw 自身のドライバーは別で、有料 API を使う場合がある）" width="900">
</p>

<p align="center">
  <sub>作者自身の運用例です。Shelly 自体にコーディネーター層は不要で、製品の全体像は上の玄関の図のとおりです。</sub>
</p>

## アーキテクチャ

### システム構成

```mermaid
flowchart TB
  U["Android 上のユーザー"] --> UI["Shelly UI\nReact Native ペイン"]

  subgraph P["ペインランタイム"]
    TP["ターミナルペイン\nCodex フォアグラウンド CLI"]
    AP["AI ペイン\nAPI とローカルのプロバイダ"]
    BP["ブラウザペイン\nドキュメントと localhost"]
    PP["プレビューペイン\nコード、Markdown、画像"]
  end

  UI --> TP
  UI --> AP
  UI --> BP
  UI --> PP

  subgraph N["ネイティブ Android ブリッジ"]
    KT["Expo Kotlin モジュール"]
    JNI["JNI C レイヤー\nforkpty と exec"]
    TV["ターミナルレンダラ\nTermux 派生エミュレータ"]
  end

  TP --> KT --> JNI
  JNI --> SH["アプリ所有のシェル\nbash, git, node, python"]
  JNI --> WR["exec ラッパー\nlinker64 と LD_PRELOAD"]
  SH --> CX["Codex ランタイム\n統合 codex_tui"]
  TP --> TV

  subgraph A["エージェントのコンテキスト"]
    LOG["ターミナルのトランスクリプト"]
    CTX["コンテキストビルダー\n秘匿化と圧縮"]
    ACT["ユーザーが承認したアクション\nコマンド実行 / diff 適用"]
  end

  TP --> LOG --> CTX --> AP
  AP --> ACT --> TP

  subgraph R["リリースパイプライン"]
    CI["GitHub Actions\nlint, typecheck, tests, APK build"]
    APK["android-latest\nAPK と latest.json"]
    CRT["codex-runtime-latest\nランタイム tarball とマニフェスト"]
  end

  CI --> APK
  CI --> CRT
  APK --> UP["Updates UI\nSHA-256 検証、インストーラへ引き渡し"]
  CRT --> RU["ランタイムアップデータ\n検証、スモークテスト、昇格、リセット"]
  UP --> UI
  RU --> CX
```

Shelly の核は、普段は別々になっている 3 つのシステム――Android ネイティブのターミナルランタイム、
フォアグラウンドの Codex CLI、コンテキストを理解する AI ペイン――のつながりにあります。
ターミナルは WebView でもリモートブリッジでもなく、Kotlin が JNI 経由で読むアプリ所有の PTY です。
更新の仕組みも 2 系統に分かれていて、APK リリースがアプリとネイティブのペイロードを更新する一方、
Codex ランタイムのレーンは SHA-256 検証とスモークテストを経てより速く動けます。

### ペインをまたぐ知能

```mermaid
flowchart LR
  subgraph AIPANE["AI ペイン"]
    U["ユーザー:「エラーを直して」"]
    R["AI: import のパスが違います..."]
    RUN["▶ 修正を実行"]
  end
  subgraph TERMPANE["ターミナルペイン"]
    CMD["$ npm run build"]
    ERR["Error: Cannot find './utils'"]
    FIX["$ mv util.ts utils.ts"]
  end
  ERR -- "トランスクリプトを注入" --> R
  RUN -- "実行" --> FIX
  U --> R
```

AI がターミナルを読む。ターミナルが AI を実行する。ユーザーはただ話すだけ。

画面レイアウト図、AI Editのゴールデンパス、ネイティブPTY(JNI forkpty)、実行中のテーマ切り替えの内部実装は[docs/ARCHITECTURE.ja.md](docs/ARCHITECTURE.ja.md)を参照してください。

---

## リリースの完全性

ここに挙げるのは、意図的に人工的な指標ではなく運用上の実態です。薄いクライアントではなく
本物の Android ネイティブなツールチェーンを配布することのコストが表れています。ビルドごとの
正確な数値（`versionCode`、コミット、アセット名、バイトサイズ、SHA-256）はリリースマニフェストに
あり、アプリ内アップデータがそれを直接読むので、このページと乖離することはありません:

- **Android APK** — [`android-latest/latest.json`](https://github.com/RYOITABASHI/Shelly/releases/download/android-latest/latest.json): `versionCode`、`versionName`、`gitSha`、`apkAssetName`、`apkSizeBytes`、`sha256`。
- **Codex ランタイム** — [`codex-runtime-latest/codex-runtime-termux.json`](https://github.com/RYOITABASHI/Shelly/releases/download/codex-runtime-latest/codex-runtime-termux.json): `codexVersion`、アセット名、`sha256`。

| 対象 | 実態 | なぜそのコストになるか |
|---|---|---|
| APK サイズ | 約 700 MB | bash / Node.js / Python 3 / git / ripgrep …に加え、Codex ランタイムをシムではない実バイナリとして同梱しているため |
| Codex ランタイム | 同梱 + 独立レーンで管理（約 160 MB） | APK より速く動けるよう、別に昇格させているため |
| リリースの検証 | インストーラに渡す前に SHA-256 を検証 | マニフェストとハッシュが一致しない APK をアップデータは拒否します |
| リリースの署名 | APK Signature Scheme v3 の鍵ローテーションによる非公開リリース鍵、CI で `apksigner` が確認 | API 28 以降の署名者がピン留めした証明書（`14:76:D9:52:…:21:2D`）で、debug → release の系譜を持っていなければ CI が失敗します。アップデータは未知の署名者を拒否します |
| ランタイムの検証 | SHA-256 + `codex_tui --version` / `codex_tui exec --help` のスモークテスト | ランタイム候補は、実際に動いてから初めて昇格します |
| リリースごとの CI | lint · typecheck · ユニットテスト · ネイティブリリースビルド · 署名済み APK + マニフェストの公開 | すべてのリリース成果物を GitHub Actions がビルドし検証します |

要するに、大きな APK と、別建てで管理される Codex ランタイムと、端末に何かが届く前に
ネイティブのリリース成果物をビルドして検証済みの更新マニフェストを生成する CI パイプライン、
ということです。正確で最新の数値は、古くなりがちなこのページにコピーするのではなく、
上にリンクしたマニフェストに置いてあります。

---

## 技術スタック

| レイヤー | 技術 |
|-------|-----------|
| フレームワーク | Expo 54 / React Native 0.81 |
| 言語 | TypeScript (strict) + Kotlin + C |
| UI | NativeWind (TailwindCSS 3) |
| 状態管理 | Zustand |
| ナビゲーション | expo-router v6 |
| ターミナル | ネイティブエミュレータ（Kotlin、Termux 派生）+ JNI forkpty（C、アプリ所有の PTY） |
| フォント | アプリ / ターミナルの可読性のための JetBrains Mono。互換性のためレガシーのピクセルフォントも同梱 |
| i18n | expo-localization + Zustand（900 キー超、EN / JA） |

---

## コントリビューション

これは個人的な道具として始まりました。コミュニティからの貢献が、それを本当の OSS プロジェクトへと形づくりつつあります。

**最初の一歩を探しているなら** [`good first issue`](https://github.com/RYOITABASHI/Shelly/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) ラベルを見てください。ユニットテストはすでに Jest で結線してあります。ルーティング、更新マニフェスト、コマンドの安全性、ネイティブブリッジのヘルパーまわりを狙ったテストは特に助かります。

**まず見るべきファイル:**

- `lib/input-router.ts` — 頭脳。自然言語をシェルコマンド、AI へのリクエスト、`@mention` に分類します
- `lib/command-safety.ts` — リスク評価エンジン。5 段階の深刻度で危険なコマンドをブロックします
- `lib/auto-savepoint.ts` — ファイル変更を監視して自動コミット。いわゆる「ゲームのセーブ」システム
- `lib/ai-edit.ts` — ステージ中のファイルに対する unified diff のステージ / 適用 / ファジー再アンカー
- `lib/theme-presets.ts` — パレット + 実行中のプリセット切り替え + Text.render のモンキーパッチ
- `components/panes/InlineDiff.tsx` — hunk 単位の Accept / Reject と書き戻し
- `modules/terminal-view/android/.../ShellyTerminalView.kt` — ネイティブのターミナルレンダラ（Kotlin + Android Canvas）
- `modules/terminal-emulator/android/src/main/jni/shelly-pty.c` — JNI forkpty のレイヤー

もっと良くできるもの――きれいなパターン、パフォーマンス改善、バグ修正――を見つけたら、**ぜひ issue か PR を上げてください**。オープンソースにしているのは、まさにそのためです。

コントリビューションガイド: **[CONTRIBUTING.md](CONTRIBUTING.md)**

---

## ビジョン

2 年後、スマホは AI チャットを動かすだけでなく、あなたが見ていない間に働くエージェントを動かしているはずです。ハードウェアはもう揃っています――40 TOPS を超える NPU、12 GB の RAM、実用速度で端末上を走る数十億パラメータのモデル。足りなかったのは計算能力ではありませんでした。本物のターミナルと、本物のツールチェーンと、本物のスケジューラを、すでに持ち歩いている 1 つの場所にまとめて置けるインターフェースです。

ローカル LLM の推論が外に問い合わせなくてよくなり、スケジュールされたタスクがスマホ自身を起こせるようになると、クラウドランナーが届かない場所から、自分のキーで動くエージェントが手に入ります。つけっぱなしのノート PC も、支払うサーバーも、結果をどこかへ送るまでは Wi-Fi さえ要りません。Wi-Fi のない飛行機の中で本物の無人作業をこなすには、こういうものが必要です。

Shelly はその未来のために、エージェント前提で作られています。ローカルとクラウドのバックエンドをまたぐエスカレーションラダーはすでに結線され、スケジューラと品質ゲートは実機テストの中で固まりつつあり、その下にはネイティブのターミナルがあります。スケジュール済みエージェントが使う環境は、あなたが開いて手で動かせる環境そのものです。

問いは「無人で端末上の AI が実現するかどうか」ではありません。そのために作られる道具が、「実際に何を検証できたのか」について正直でいられるかどうかです。

---

## 作者について

**RYO ITABASHI** — [Rebuild Factoryz](https://rebuildfactoryz.com/) の Creative Director。ブランディングとデザインが本業で、コードは本業ではありません。それが実際にどう成り立っていて、なぜ出荷物の基準を下げないのかは、上の[ストーリー](#ストーリー)に書いてあります。

スクリーンショットに写っているキーボードは **Nacre** ――モバイルの入力問題を解くために（これも AI との会話だけで）作った、分割レイアウトの Android IME です。Shelly がインターフェースを担当し、Nacre が入力を担当する。この 2 つで、スマホでの本格的な開発が現実的になります。

**どちらも Galaxy Z Fold6 で設計・テスト・リリースしています。コードを書いた AI エージェントは、スマホと Windows PC の両方で動かしました。**

事例・登壇テーマ・お仕事のご相談: [ryoitabashi.github.io](https://ryoitabashi.github.io/ja/)

---

## サポート

Shelly は個人による自己資金のプロジェクトです。Termux のセットアップを 1 回省けたとか、スマホでの開発が現実になったとか、そういうことがあればコーヒー 1 杯がとても効きます。（Z Fold8 でも構いません――もちろん検証目的に限りますが。）

<p align="center">
  <a href="https://buymeacoffee.com/ryo1221"><img alt="Buy Me a Coffee" src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black"></a>
</p>

ほかにもこんな応援の仕方があります:

- ⭐ このリポジトリに Star を付ける
- 🐛 [バグを報告する](https://github.com/RYOITABASHI/Shelly/issues)
- 🔧 PR を送る — [コントリビューション](#コントリビューション)を参照
- 💬 Shelly で作ったものをシェアする
- 👍 [AlternativeTo](https://alternativeto.net/software/shelly-terminal/about/) で Like やレビューをする

<p align="center">
  <a href="https://alternativeto.net/software/shelly-terminal/about/?utm_source=badge&utm_medium=referral"><img alt="Shelly Terminal | AlternativeTo" src="https://alternativeto.net/static/badges/badge-compact-color.svg" width="171" height="55"></a>
</p>


このリポジトリ上部の「Sponsor」ボタンから GitHub Sponsors も利用できます。

---

## 既知の制限

Shelly はリリース前の Android ソフトウェアです。まだ完璧でないと分かっていることを書いておきます。

- **実機検証は 1 台だけです** — 「検証済み」と書いてあるものは、すべて実機の Galaxy Z Fold6（N=1）で確認したものです。ほかの端末で Shelly を動かした方は、`shelly doctor --report` の出力を貼って[端末レポート](https://github.com/RYOITABASHI/Shelly/issues/new?template=device-report.yml)を送ってください。その端末で何が動き、何が壊れるかが分かります。詳しくは [docs/device-testing.md](docs/device-testing.md)（英語）。

- **デフォルトではオフラインモードがありません** — クラウド AI 機能にはインターネット接続が必要です。`@local` によるローカル LLM は、同梱カタログと llama.cpp / llama-server のコントロールでオフラインでも動きます。実際のデフォルトは Qwen3.5-0.8B Q4_K_M、オンデマンド用途への推奨アップグレードが Qwen3.5-2B Q4_K_M、Qwen3 1.7B はその中間、4B / 9B は短時間の品質確認用です。
- **同梱セット以外のツール** — Shelly には bash、Node.js、Python 3、git、curl、ssh、sqlite3、tmux、vim、less、jq、make、および GNU coreutils 一式が入っています。**入っていない**主なものは `busybox`、`watch`（procps-ng）、`htop`、そしてほとんどのネットワークデーモンです。`watch`が必要な場合は回避策`while true; do clear; <cmd>; sleep 1; done`を使う(bug #34として追跡中)か、Termuxを併用してください。それ以外が必要なら、`modules/terminal-emulator/android/src/main/jniLibs/` にバイナリを追加する PR を送ってください。
- **`busybox` は同梱していません** — `busybox httpd`、`busybox nc` などの applet は `command not found` になります。使える範囲で単体版（`curl`、同梱の `nc`、`python3 -m http.server`）を使うか、自分で `busybox-static` を同梱してください。bug #35 として追跡中です。
- **`@team` は複数の API に同時にルーティングします** — 実行前の確認ステップなしに、すべてのプロバイダのクレジットを一度に消費します。意識して使ってください。
- **一部編集済みのファイルに対する複数 hunk の Accept** — hunk 単位の Accept はファジー再アンカーを使うので後続の hunk も着地しますが、AI の diff がすでに別内容へ編集済みのコンテキストを参照している場合、その hunk は拒否され、再生成を促すトーストが出ます。
- **ターミナルフォントの不一致** — アップグレード後に保存済みのレガシーテーマの表示が崩れる場合は、Settings → Display → Theme で 5 つのカラープリセット（Case File、Blue、Red、Purple、Green）のいずれかに切り替えてください。
- **Codex CLI は Shelly が管理するランタイムルーティングを通ります** — エージェントのワーカーは APK 同梱版で動き、その版はレビューを経た変更でしか動きません。ターミナルの Codex は、まず `~/.shelly-runtime/codex/current` の健全なアプリデータ側ランタイムを優先し、次に APK 同梱ランタイムにフォールバックします。`codex --version` が失敗する場合は `shelly-doctor`、`shelly-update-clis codex --check-only` を実行するか、**Settings → Updates → Repair Codex / Reset** を使ってください。
- **Codex のログインはアプリ内デバイスコード OAuth フローです** — 任意のターミナルペインで素の `codex` か `codex-login --open` を実行します。Shelly は `~/.codex/auth.json` を検証し、無い / 無効なら OpenAI の検証ページをアプリ内ブラウザペインで開き、成功したら `~/.codex/auth.json` をパーミッション `0600` で書き込んでから、通常の Codex TUI を起動します。OpenAI API キーは不要で、ChatGPT の Plus / Pro / Business / Enterprise サブスクリプションに乗ります。デバイスコードには 15 分のタイムアウトがあるので、切れたら再実行してください。確認は `shelly-doctor` で行えます（`~/.codex/auth.json` の有無を報告します）。
- **`/sdcard` へのアクセスには MANAGE_EXTERNAL_STORAGE が必要です** — Android 11 以降の Scoped Storage は、この権限なしでは `/sdcard` 配下への直接の `open(2)` をブロックします。Shelly は初回起動時に要求しますが、拒否すると `source /sdcard/Download/foo.sh` は `Permission denied` で失敗します。あとから付与する場合はシステムの 設定 → アプリ → Shelly → 権限 → ファイルとメディア → すべてのファイルの管理を許可 から。
- **Gemini は API のみです** — Gemini はキーを設定した API プロバイダとして利用できます（AI ペイン、`@gemini`、`@team`、バックグラウンドエージェント）。このリリースには Gemini CLI の同梱も、対話的な `gemini` ログインフローもありません。
- **非常に大きなペーストやバイナリのペースト** — ペースト経路は PTY への一発書き込みです。数 MB のクリップボードペイロードは目に見えて時間がかかり、UI が一瞬止まることがあります。バイナリ内容（非 UTF-8 バイト、ヌル文字）はサポートされた転送手段ではなく、シェルのバッファを壊す可能性があります。バイナリ転送には `curl -O` / `scp` / `/sdcard/Download/` の受け渡しを使ってください。
- **CLI セッション中の折りたたみ / 回転 / 画面分割** — Shelly はレイアウト変更を生き延びますが、Android の Activity 再生成をまたいでターミナル状態が常に保持されるわけではありません。激しいマルチタスク（素早い折り曲げ ↔ 展開、フォアグラウンドジョブ実行中の画面分割ドラッグ）の前に、保存やコミットを済ませてください。特に AI CLI のストリーミングは、回転させる前に完了させるか Ctrl-C で中断するのが安全です。

## 権限

Shelly はシェルコマンドを実行し、ファイルを編集し、AI API を呼び、資格情報を保存するターミナルアプリです。この組み合わせには、一般的なアプリより多くの Android 権限が必要になります。それぞれの理由、拒否した場合に何が起きるか、代替手段を書いておきます。

| 権限 | 理由 | 拒否した場合 | 代替 |
|---|---|---|---|
| **MANAGE_EXTERNAL_STORAGE** | ターミナルが `/sdcard/Download` などの共有ディレクトリのスクリプトを読むため。「adb push でファイルを送り、シェルから source する」という定番のワークフローにはこれが必要です。 | `source /sdcard/Download/*.sh` が `Permission denied` で失敗します。`$HOME`（アプリの専用データディレクトリ）内はすべて従来どおり動きます。 | SAF ベースのファイル単位インポート UI を Play ストア配布向けに計画中です（DEFERRED P3）。当面は 設定 → アプリ → Shelly → 権限 → ファイルとメディア → すべてのファイルの管理を許可 から付与してください。 |
| **INTERNET** | AI API の呼び出し（Gemini、Groq、Perplexity、Cerebras、OpenRouter、OpenAI 互換 / ローカルサーバー）と、CLI のアカウント / デバイス認証フロー。CLI 更新のランタイムチェックにも使います。 | クラウド AI 機能とログイン / 更新フローが動かなくなります。ローカル LLM（`@local`）とターミナル機能はすべて動きます。 | 完全に端末上で推論するなら `@local` を使ってください。 |
| **POST_NOTIFICATIONS** | CLI の完了通知（長時間かかるコマンドがシステム通知を出す）。 | 「コマンドが終わった」という通知が出なくなります。 | — |
| **FOREGROUND_SERVICE** | アプリをバックグラウンドに回してもターミナルを生かし続けるため。 | アプリを切り替えたときに、シェルプロセスが OS に殺される可能性があります。 | — |
| **RECORD_AUDIO** | 音声入力（VoiceChat + VoiceChain）。 | 音声機能が無効になります。入力は通常どおり打てます。 | — |

Shelly の配布は当面 GitHub Releases 経由で、Google Play や F-Droid ではまだありません。`MANAGE_EXTERNAL_STORAGE` 権限は Play ストアの全ファイルアクセス審査を必要とするため、フォールバックとして SAF ベースのインポート経路が用意できるまで、Play ストアでの配布は先送りしています。

---

## セキュリティ

Shelly はあなたの端末上でコマンドを実行します。安全機構はベストエフォートの層であって、保証ではありません。

- **セキュリティモデル** — Shelly は堅牢化された VM ではなく、通常の Android アプリサンドボックスです。ターミナルのコマンドと承認済みの AI エージェントのアクションは、アプリの uid として動き、アプリがアクセスできるものは読み書きできます。
- **コマンドの安全性はベストエフォートのパターンマッチングです** — 5 段階のリスク評価はパターンマッチングで動き、現在は引用符を解釈する字句解析と、シェルの引用符で分割したネットワークツール（`cu''rl`、`"c"url`、`w\get`）の検出も含みます。よくある危険なパターン（`rm -rf /`、`dd if=` など）は捕まえますが、サンドボックスではありません。ファイアウォールではなくシートベルトだと考えてください。
- **エージェントのコマンドゲート** — CLI ワーカー（Codex や Claude Code）が実行しようとするコマンドは、すべて 1 つのゲートを通ります: command-safety、ワークスペースの境界チェック（オプションに付いたパスやリダイレクトを含む）、有効にしていればエージェントの安全ルール（POLICY-001）。無人実行で承認が必要なものに当たった場合は拒否されます。エージェントごとに **承認なしで実行** を OFF（既定）/ *標準* / *すべて* にでき（[詳細](#エージェントのロール)）、効くのは有人実行だけで、自動許可はすべてエージェントのチャットに記録されます。
- **APK は CI のリリース APK で配布しています** — GitHub Actions がリリース APK をビルドし、Shelly の非公開リリース鍵で署名して（[署名鍵のローテーション](#署名鍵のローテーション2026-10)参照）、ローリングの `android-latest` リリースに公開します。本番相当の署名保証が必要なら、リポジトリを clone して自分の keystore でビルドしてください。[ソースからビルド](#ソースからビルド)を参照。
- **自律エージェントはゲートされていて、自由に動き回りません** — AI ペインのチャットは明示的な API プロバイダを使います。エージェントのステップは Codex（あなたの ChatGPT サインイン）や Claude Code（Settings → Anthropic API Key があればそれ。無ければ有人実行はサインイン中のサブスクリプション、無人実行は Settings →「Claude subscription for unattended runs」がオン〈既定〉のときだけ）でも動きます。どのエンジンで動いても、シェルコマンドの実行やリスクのあるアクションは Shelly の承認 / コマンドゲートのパスを通ります。エージェントが無人で動いていて承認が必要なアクションに当たった場合は、未レビューのまま走るのではなく fail-closed で止まります。
- **API キーは SecureStore に保存されます** — キーがログやデバッグ出力に書き出されることはありません。SecureStore は対応端末では Android Keystore の暗号化を使います。
- **`shelly-doctor` / `shelly doctor`** — シェル / ネイティブバイナリの有無、同梱 Codex バイナリ、JS ディスパッチャ、ローカル LLM エンドポイント、`~/.codex/auth.json` の有無を報告します。何かおかしいと感じたら実行してください。
- **ログの秘匿化** — Shelly はアプリのデバッグログを書く前に、よくある API キーやトークンのパターンを伏せ字にします。これはガードレールであって、シークレットをプロンプトやターミナル出力に貼ってよいという意味ではありません。
- **利便性 ≠ セキュリティ** — Shelly はシェルの実行、AI のディスパッチ、ファイル編集、API キーの保管、広いストレージアクセスを 1 つのアプリに束ねています。強力ですが、どれか 1 層が破られると他の層にも影響しうるということでもあります。ソースを読み、自分の keystore でビルドし、Shelly は開発ツールとして扱ってください。本番のサーバー環境としてではなく。

脅威モデルと非公開の脆弱性報告手順については [SECURITY.md](./SECURITY.md) を参照してください。

ChatGPT リモート操作、ClosePaw への引き渡し、MCP サーバー、定期実行エージェント、保存したキーを止める・取り消す方法は [docs/revoke-access.ja.md](./docs/revoke-access.ja.md) を参照してください。

---

## プライバシー

- **ユーザープロファイルの学習** — Shelly はあなたのコマンドの傾向と AI の使い方を観察して、提案をパーソナライズします（`lib/user-profile.ts`）。このデータは AsyncStorage に端末内で保持されます。Profile Learningが有効な状態でクラウドAIへメッセージを送ると、応答品質を上げるためにプロファイルのコンテキストがAPIリクエストに含まれます。設定 → AgentsにはProfile LearningトグルとReset Profileアクションがあります。
- **コンパニオンの頭脳のルーティング** — コンパニオン（既定の Shelly 人格）のスレッドの返信は、「Companion brain」（Settings → Agents）を既定の Auto のままにしている場合、明示的に選んだプロバイダと同じくクラウドに送られます。Cerebras・Groq・Gemini・OpenRouter のいずれかのキーが設定されていれば、そのプロバイダがコンパニオンの返信を生成します（失敗したとき、またはキーが無いときは端末上にフォールバック）。設定済みのキーに関係なくコンパニオンを完全にローカルに保つには「On-device only」に切り替えてください（`lib/companion-brain.ts`）。
- **永続エージェントメモリ** — `MEMORY_ENABLED`は`true`で、エージェント別の想起・書き込み・一覧は既定でMEMORY-001を使います。このJSONレコードはAES-256-GCMと端末のSecureStoreに保管した鍵で保存時暗号化されますが、新ストアが失敗すると旧G2 markdown/Obsidian経路へフォールバックし、共有`_global`の書き込みも現在はG2を直接使います。また`touchesPii`分類シグナルは生成されますがmodel eligibilityをまだ制御しないため、secret patternではない機微な文章がcloud routingから除外されるとは仮定しないでください。
- **テレメトリなし** — Shelly は外部に情報を送りません。アナリティクスも、クラッシュレポートも、利用状況のトラッキングもありません。ネットワーク通信が発生するのは、あなたが起こしたことだけです――AI API の呼び出し、Codex の認証、更新チェック / ダウンロード、ブラウザペインの利用、そしてあなたが設定したローカル / API のエンドポイント。
- **ローカル LLM モード** — 完全にプライベートに使いたい場合は、llama.cpp 経由でローカルの GGUF モデルを設定してください。実際のデフォルトは Qwen3.5-0.8B Q4_K_M、メモリに余裕があるときの推奨アップグレードが Qwen3.5-2B Q4_K_M、Qwen3 1.7B はその中間、4B / 9B は短時間の品質確認用に用意しています。処理はすべて端末上で完結します。

---

レビュアー・ライター向けの事実資料（作者による記述、検証手順つき）: [docs/press-kit.md](./docs/press-kit.md)（英語）

---

## ライセンス

[GPLv3](./LICENSE) — Copyright (c) 2026 RYO ITABASHI

このプロジェクトには [Termux](https://github.com/termux/termux-app) 由来のコードが含まれています。取り込んでいるのは `terminal-emulator` と `terminal-view` ライブラリで、これらは Apache License 2.0 です（Termux アプリ全体は GPLv3）。

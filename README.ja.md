<p align="right"><a href="README.md">Read in English</a></p>

<p align="center">
  <img src="docs/images/shelly-logo.png" alt="Shelly" width="120">
</p>

<h1 align="center">Shelly</h1>

<h3 align="center">PC なしで、AI に Android の中で仕事をさせるアプリ。</h3>

<p align="center">
  <a href="https://github.com/RYOITABASHI/Shelly/actions/workflows/build-android.yml"><img alt="Build" src="https://img.shields.io/github/actions/workflow/status/RYOITABASHI/Shelly/build-android.yml?branch=main&style=flat-square&label=android%20build"></a>
  <img alt="License" src="https://img.shields.io/badge/license-GPLv3-blue?style=flat-square">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Android%207.0%2B%20arm64-00D4AA?style=flat-square&logo=android&logoColor=white">
  <a href="https://glama.ai/mcp/servers/RYOITABASHI/Shelly"><img alt="Glama MCP server score" src="https://glama.ai/mcp/servers/RYOITABASHI/Shelly/badges/score.svg"></a>
</p>

してほしいことと時刻を打つだけです。Codex などの AI エージェントがスマホの中のフォルダで作業し、結果がチャットに届きます。HTML や Markdown のファイルを作ったときは、結果の下のリンクからそのまま開けます。

<p align="center">
  <a href="docs/videos/demo-first-job.mp4"><img src="docs/images/demo-first-job.gif" alt="スマホから Codex に花屋のページを頼み、OK と返し、結果の下のリンクから完成したページを開く" width="360"></a>
</p>

<sub>Galaxy Z Fold6 での実際の実行の画面を、拡大して編集したものです。約 2 分の待ち時間は早送りしています。押すと動画が開きます。AI は Codex（ChatGPT の契約で使うクラウドの AI）です。</sub>

中身は、本物のターミナルとエージェントの実行環境です。エージェントは、あなたの許可した範囲でスマホを使います。

- **PC がいらない。** シェル、Git、Node.js、Python、予約実行が、スマホだけで動きます。中継サーバーも root も不要です。
- **会話と文章作成は、圏外でも動く。** モデルを一度入れれば、機内モードでも画面ロック中でも、予定どおりに書きます。
- **許可した範囲だけ。** 危険な操作は拒否し、許可した範囲を越える操作は端末で確認します。「この相手の、この操作を、この対象だけ」と許可を絞れます。
- **外から来た指示は信用しない。** 通知や外部エージェントから始まった実行には印を付け、書き込みと送信を制限します。
- **止まった理由が残る。** 無人の実行も、何をして、なぜ終わったかを端末内に記録します。
- **どのエージェントからも。** MCP に対応したエージェントを接続できます。サーバーは既定で無効です。

クラウドの AI は任意です。文章を書くだけの仕事なら、端末内のモデルでも動きます。

**[導入](#導入)** · **[最初の一歩](#最初の一歩)** · **[安全の仕組み](#安全の仕組み)** · **[エージェントをつなぐ](#mcp-でエージェントをつなぐ)** · **[制限](#対応状況と制限)** · **[リファレンス](docs/REFERENCE.ja.md)**

## もう1つのデモ

**片方のエージェントが書き、もう片方が確認する。アプリを閉じても続きます**

https://github.com/user-attachments/assets/700e7547-5645-435d-ba93-c5e2e2ce68ca

両方のエージェントが実行するコマンドは、すべて Shelly の判定を通ります。<sub>字幕つき、早送りあり。このデモはクラウドのエージェント（Codex と Claude Code）を使っています。[ほかのデモ](docs/REFERENCE.ja.md#動作デモ)</sub>

## 導入

Android 7.0 以上の arm64 端末が必要です。本物のツールを同梱しているため、APK は約 700 MB あります。

1. [Releases](https://github.com/RYOITABASHI/Shelly/releases) から APK を入れます。[Obtainium](https://github.com/ImranR98/Obtainium) も使えます。
2. Shelly を開きます。ターミナルはすぐに使えます。bash、Git、Node.js、Python 3、curl、ssh、SQLite、tmux、vim、ripgrep が入っています。
3. ターミナルから `/sdcard` を使えるように、Android が**すべてのファイルへのアクセス**を尋ねます。断っても、Shelly 専用のフォルダの中では動きます。

更新はアプリ内で受け取れ、公開済みの SHA-256 と照合してから入ります。Google Play と F-Droid にはまだありません。自分でビルドする場合は[ソースからビルド](docs/REFERENCE.ja.md#ソースからビルド)へ。

## 最初の一歩

**1. AI にサインインする。** ターミナルで `codex` を実行し、表示されるサインインのページに従います。ChatGPT の契約で使えるので、API キーは不要です。Claude Code を使う場合は[こちら](docs/REFERENCE.ja.md#claude-code)へ。

**2. 仕事を頼む。** AI ペインにこう打ちます。

```text
@agent 2分後に、Codexで ~/hello/index.html に短い自己紹介ページを作って
```

Shelly が時刻、担当する AI、作業するフォルダを読み上げます。「OK」と返すと、Android のアラームに登録します。

**3. 結果を見る。** 終わると通知が届き、AI ペインに結果が出ます。ページは `~/hello` にでき、結果の下の「index.html を開く」から見られます。**実行履歴**ペインには、いつ何が動き、どう終わったかが並びます。サイドバーの**全停止**は、実行中のものも含めてすべて止めます。

**4. 毎日の仕事にする。** くり返しの時刻で頼みます。

```text
@agent 毎朝7時に、Codexで ~/hello/index.html を見直して、改善点を挙げて
```

そのフォルダの中のファイルを読む、直すといった作業は、あなたがいなくても進みます。自分で書いたスクリプトの実行など、承認が要る手順は、あなたがいない間は断られます。

### アカウントも通信も使わない場合

**設定 → ローカルLLM** を開き、llama.cpp のセットアップを実行して、モデルをダウンロードします。短い文章には Qwen3.5-2B（1.3 GB）が向いています。Qwen3.5-0.8B（0.6 GB）はより軽いモデルです。ダウンロードが済めば、文章を書くだけの仕事は通信なしで端末内で動きます。

```text
@agent 自律で毎朝7時に朝の挨拶文を書いて
```

ほかの AI サービスや Web 検索は、[AI サービスの設定](docs/REFERENCE.ja.md#ai-の設定)へ。

## 安全の仕組み

| | Shelly がすること |
|---|---|
| **拒否する** | ホームフォルダの全削除など、致命的と判定したコマンド。Shelly の規則やエージェントの定義を、エージェントが書き換えること |
| **確認する** | 作業フォルダの外に出る、プログラムを実行する、データを送るといったエージェントの操作。スマホの上で答えます |
| **不在なら断る** | 無人の実行で承認が要る操作は、推測で進めずに断ります |
| **制限する** | 通知や別のエージェントなど、外から始まった実行 |
| **記録する** | 判定、結果、終わった理由。端末内に残ります |
| **止める** | 全停止は、動いているエージェントを終わらせ、新しい実行を断ります。MCP から届くコマンドとファイル書き込みも断ります |

承認は緩めることもできます。エージェントごとの**承認なしで実行**と、ほぼすべての承認に自動で答える**すべての承認を省略**があります。どちらも既定でオフです。オンにしても、致命的なコマンドは拒否されます。

**守れないこと**

- 自分で打ったコマンドは判定しません。あなたのターミナルだからです。
- 判定はパターン照合です。シートベルトであって、隔離環境ではありません。すべてが 1 つの Android アプリとして動きます。
- 自分で始めた実行が、途中で Web ページやファイルを読んでも、その内容に「信用しない」印は付きません。
- ChatGPT アプリから Codex を遠隔操作する場合（`shelly codex pair`）、Codex のコマンドは Shelly の判定を**通りません**。

詳しくは：[セキュリティ](docs/REFERENCE.ja.md#セキュリティ) · [脅威モデル](SECURITY.md) · [それぞれの止め方](docs/revoke-access.ja.md)

## MCP でエージェントをつなぐ

スマホの中や、自分の別の端末にある MCP クライアントから、Shelly に依頼できます。実行するかどうかは Shelly が判定し、最後に決めるのはスマホの前のあなたです。

1. **設定 → エージェント**で **MCPサーバー**をオンにし、**MCPトークンをコピー**でトークンをコピーします。
2. **MCP: 接続できる相手**を選び、クライアントの接続先をそれに合わせます。ヘッダーに `Authorization: Bearer <トークン>` を付けます。
   - **この端末だけ**（既定）: `http://127.0.0.1:8767/mcp`。パソコンからは `adb forward` か SSH トンネルで使えます。
   - **Tailscale 経由も許可**: `http://<スマホの Tailscale アドレス>:8767/mcp`。同じ Wi-Fi からの接続は切断します。
   - **同じネットワークからも許可（暗号化なし）**: `http://<スマホのアドレス>:8767/mcp`。
3. 必要なものだけオンにします。

| 種類 | 操作 | 既定 |
|---|---|---|
| 読み取り | `device_status`、`list_agents`、`list_repos`、`git_status`、`read_agent_audit` | サーバーと同時にオン |
| ターミナルの出力 | `read_terminal_output` | オフ |
| 診断 | `read_logs`、`get_settings`（秘密は含まない） | オフ |
| 登録済みエージェントの実行 | `run_agent`、`get_run_result` | オフ。**常に許可**を押すまで毎回確認します。許可が効くのは、その相手とそのエージェントだけです |
| コマンドとファイル | `run_command`、`write_file` | オフ。**MCP: 承認なしで実行**をオンにしない限り、毎回確認します |

Shelly が画面に出ていないときに確認が要る `run_agent` が届くと、待たせずに断ります。

サーバーは暗号化なしの HTTP で話します。スマホの中だけなら通信は外に出ません。Tailscale 経由の通信は Tailscale が暗号化します。**同じネットワークからも許可**を選ぶと、トークンが暗号化されずに流れ、同じ Wi-Fi にいる人に読まれるおそれがあります。トークンはどの設定でも必要です。詳しくは [MCP のリファレンス](docs/REFERENCE.ja.md#外部エージェントと-mcp)へ。

## 対応状況と制限

- **確認した端末は 1 台です。** 「確認済み」は、すべて Galaxy Z Fold6 での結果です。別の端末で使ったら、[端末レポート](https://github.com/RYOITABASHI/Shelly/issues/new?template=device-report.yml)を送ってもらえると助かります。
- **圏外で動くのは会話と文章作成です。** 上の端末を機内モードにして、会話、手動の実行、画面ロック中の予約実行が最後まで動くことを確かめました。コーディングエージェントと Web 調査には通信が必要です。
- **小さなモデルなりの間違いをします。** 書いたものは、使う前に確認してください。
- **「Local」の会話は、端末の中だけで答えます。** クラウドの API キーを保存していても送りません。**設定 → エージェント**でクラウドの利用をオンにすると、ペインの表示が **Local+Cloud** に変わります。
- **予約実行は端末メーカーに左右されます。** 裏の処理を止める機種があります。電池の最適化から Shelly を外し、最初の数回は結果を確かめてください。
- **実行記録の改ざんは防げません。** 記録は Agent Runs の「アクティビティ」にまとまっていますが、Shelly の中で動くプログラムなら、そのファイルを書き換えられます。

いつ何を確認したか：[docs/STATUS.ja.md](docs/STATUS.ja.md) · そのほかの制限：[既知の制限](docs/REFERENCE.ja.md#既知の制限)

## 任意の機能

どれも本体には必要ありません。一部は、今後本体から分けて拡張にします。

- **ターミナルのコーディングエージェント。** [Codex](docs/REFERENCE.ja.md#サインイン) は同梱で、ChatGPT のサインインで使えます。[Claude Code](docs/REFERENCE.ja.md#claude-code) は `claude-install` で入ります。Shelly がエージェントの手順として動かすときは、コマンドが判定を通ります。
- **ChatGPT からの遠隔操作。** `shelly codex pair`。先に[安全の仕組み](#安全の仕組み)の注意を読んでください。
- **ほかのアプリの操作。** 別アプリの [ClosePaw](docs/REFERENCE.ja.md#外部エージェントと-mcp) を通します。Shelly は渡す前に確認します。
- **スクリプトからスマホの機能を使う。** [`shelly device`](docs/REFERENCE.ja.md#シェルからスマホの機能を使う)：電池、クリップボード、通知、読み上げ、共有。

## もっと知る

[マニュアル](docs/MANUAL.ja.md) · [リファレンス](docs/REFERENCE.ja.md) · [機能](docs/FEATURES.ja.md) · [アーキテクチャ](docs/ARCHITECTURE.ja.md) · [変更履歴](CHANGELOG.md) · [Shelly のストーリー](docs/STORY.ja.md)

**プライバシー。** 分析、クラッシュ報告、利用状況の追跡はありません。API キーは Android の暗号化された領域に保存します。[詳しく](docs/REFERENCE.ja.md#プライバシー)

**開発への参加。** Issue と PR を歓迎します。[CONTRIBUTING.md](CONTRIBUTING.md) から始めてください。

**応援。** Shelly は RYO ITABASHI が一人で、自費で作っています。スターが付くと見つけてもらいやすくなります。[コーヒーをおごる](https://buymeacoffee.com/ryo1221)こともできます。

## ライセンス

[GPLv3](LICENSE) — Copyright (c) 2026 RYO ITABASHI

このプロジェクトには [Termux](https://github.com/termux/termux-app) 由来のコード（`terminal-emulator` と `terminal-view`、Apache License 2.0）が含まれます。Termux アプリ全体は GPLv3 です。

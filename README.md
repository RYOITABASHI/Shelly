<p align="right"><a href="README.ja.md">日本語で読む</a></p>

<p align="center">
  <img src="docs/images/shelly-logo.png" alt="Shelly" width="120">
</p>

<h1 align="center">Shelly</h1>

<h3 align="center">Let an AI agent work on your Android phone. No PC needed.</h3>

<p align="center">
  <a href="https://github.com/RYOITABASHI/Shelly/actions/workflows/build-android.yml"><img alt="Build" src="https://img.shields.io/github/actions/workflow/status/RYOITABASHI/Shelly/build-android.yml?branch=main&style=flat-square&label=android%20build"></a>
  <img alt="License" src="https://img.shields.io/badge/license-GPLv3-blue?style=flat-square">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Android%207.0%2B%20arm64-00D4AA?style=flat-square&logo=android&logoColor=white">
  <a href="https://glama.ai/mcp/servers/RYOITABASHI/Shelly"><img alt="Glama MCP server score" src="https://glama.ai/mcp/servers/RYOITABASHI/Shelly/badges/score.svg"></a>
</p>

Type what you want and when. An AI agent such as Codex does the work in a folder on your phone, and the result comes back in the chat. If it made an HTML or Markdown file, a link under the result opens it.

<p align="center">
  <a href="docs/videos/demo-first-job.mp4"><img src="docs/images/demo-first-job.gif" alt="Asking Codex from the phone for a flower shop page, answering OK, then opening the finished page from the link under the result" width="360"></a>
</p>

<sub>Screens from a real run on a Galaxy Z Fold6, enlarged and edited. The wait of about 2 minutes is sped up. Tap for the video. The AI is Codex, a cloud agent used with a ChatGPT plan.</sub>

Shelly is a real terminal with an agent runtime inside. Your agents go through it to use the phone, within the limits you set.

- **No PC.** Shell, Git, Node.js, Python and scheduled runs work on the phone itself, with no relay server and no root.
- **Writes and talks offline.** Install a model once, and chat and writing agents keep working in airplane mode, on schedule, with the screen locked.
- **Only what you allow.** Dangerous actions are refused. Anything beyond what you allowed asks on the phone. A grant can be limited to one client, one operation and one target.
- **Outside instructions are not trusted.** Runs started by a notification or another agent are marked, and their writes and sends are restricted.
- **You can see why it stopped.** Unattended runs leave a record on the phone of what they did and why they ended.
- **Any MCP agent can connect.** The server is off by default.

Cloud AI is optional. Writing jobs can run on a model inside the phone.

**[Install](#install)** · **[First steps](#first-steps)** · **[How it stays safe](#how-it-stays-safe)** · **[Connect an agent](#connect-an-agent-over-mcp)** · **[Limits](#status-and-limits)** · **[Reference](docs/REFERENCE.md)**

## Another demo

**One agent writes, another reviews, and it keeps going with the app closed**

https://github.com/user-attachments/assets/700e7547-5645-435d-ba93-c5e2e2ce68ca

Every command both agents run goes through Shelly's gate. <sub>Captioned and sped up. This demo uses cloud agents (Codex and Claude Code). [More demos](docs/REFERENCE.md#see-it-run).</sub>

## Install

You need an arm64 phone with Android 7.0 or newer. The APK is about 700 MB, because the tools inside it are real binaries.

1. Download the APK from [Releases](https://github.com/RYOITABASHI/Shelly/releases) and install it. [Obtainium](https://github.com/ImranR98/Obtainium) works too.
2. Open Shelly. The terminal is ready right away, with bash, Git, Node.js, Python 3, curl, ssh, SQLite, tmux, vim and ripgrep included.
3. Android asks for **All files access** so the terminal can reach `/sdcard`. If you refuse, Shelly still works inside its own folder.

Updates arrive inside the app and are checked against a published SHA-256. Shelly is not on Google Play or F-Droid yet. To build it yourself, see [Build from source](docs/REFERENCE.md#build-from-source).

## First steps

**1. Sign in to an AI.** In the terminal, run `codex` and follow the sign-in page. It uses your ChatGPT plan; no API key is needed. Prefer Claude Code? See [Claude Code](docs/REFERENCE.md#claude-code).

**2. Give it a job.** In an AI pane, type:

```text
@agent in 2 minutes, use Codex to make a short self-introduction page at ~/hello/index.html
```

Shelly reads back the time, the AI and the folder it will work in. Reply `OK` and it registers an Android alarm.

**3. See the result.** A notification tells you when it ends, and the result appears in the AI pane. The page is in `~/hello`, and the **Open index.html** link under the result shows it. The **Agent Runs** pane lists what ran, when, and how it ended. **STOP ALL** in the sidebar stops everything, including runs in progress.

**4. Make it a routine.** Use a repeating time instead:

```text
@agent every morning at 7, use Codex to look at ~/hello/index.html and list what to improve
```

Reading and editing files in that folder runs without you. A step that needs your approval, such as running a script it just wrote, is refused while you are away.

### Without an account or a network

Open **Settings → Local LLM**, run the llama.cpp setup, and download a model. Qwen3.5-2B (1.3 GB) suits short writing; Qwen3.5-0.8B (0.6 GB) is lighter. After the download, jobs that only write text run on the phone, offline:

```text
@agent autonomously write a short good-morning message every day at 7am
```

Other AI services and web search are covered in [Set up AI services](docs/REFERENCE.md#configure-ai).

## How it stays safe

| | What Shelly does |
|---|---|
| **Refuses** | Commands it rates critical, such as wiping the home folder, and any change an agent tries to make to Shelly's own rules or agent definitions |
| **Asks you** | Agent actions that leave the workspace, run programs, or send data. You answer on the phone |
| **Declines when you are away** | In an unattended run, a step that needs approval is refused, not guessed |
| **Restricts** | Runs that began outside: from a notification or from another agent |
| **Records** | Gate decisions, results and the reason a run ended, stored on the phone |
| **Stops** | STOP ALL ends running agents and refuses new ones. It also refuses commands and file writes that arrive over MCP |

You can loosen the approvals. **Run without approval** can be set per agent, and **Skip all approvals** answers almost all of them for you. Both are off by default, and critical commands are still refused either way.

**What this does not protect against**

- Commands you type yourself are not judged. It is your terminal.
- The gate matches patterns. It is a seatbelt, not a sandbox: everything runs as one ordinary Android app.
- If you start a run yourself and it reads a web page or a file on the way, that content is not marked as untrusted.
- Codex controlled remotely from the ChatGPT app (`shelly codex pair`) runs its commands **without** going through Shelly's gate.

Details: [Security](docs/REFERENCE.md#security) · [Threat model](SECURITY.md) · [How to turn each thing off](docs/revoke-access.md)

## Connect an agent over MCP

An MCP client on the phone, or on another of your devices, can ask Shelly to do things. Shelly decides, and you stay in charge on the phone.

1. In **Settings → Agents**, turn on **MCP Server** and tap **Copy MCP Token**.
2. Choose **MCP: Who can connect** and point your client at the matching address, with the header `Authorization: Bearer <token>`:
   - **This device only** (default): `http://127.0.0.1:8767/mcp`. A computer can use it through `adb forward` or an SSH tunnel.
   - **Also over Tailscale**: `http://<Tailscale address of the phone>:8767/mcp`. Connections from the same Wi-Fi are dropped.
   - **Also from the same network (not encrypted)**: `http://<phone-address>:8767/mcp`.
3. Turn on only the groups you need:

| Group | Tools | Default |
|---|---|---|
| Read | `device_status`, `list_agents`, `list_repos`, `git_status`, `read_agent_audit` | On with the server |
| Terminal output | `read_terminal_output` | Off |
| Diagnostics | `read_logs`, `get_settings` (secrets left out) | Off |
| Run your agents | `run_agent`, `get_run_result` | Off. Asks until you tap **Always allow**, which covers that client and that agent only |
| Commands and files | `run_command`, `write_file` | Off. Every call asks, unless you turn on **MCP: Run without approval** |

If a request needs your answer while Shelly is not on screen, `run_agent` is refused rather than left waiting.

The server speaks plain HTTP. On the phone itself that stays inside the phone, and Tailscale encrypts its own traffic. With **Also from the same network**, the token crosses the network unencrypted and anyone on that Wi-Fi may read it. The token is required in every case. More: [MCP reference](docs/REFERENCE.md#external-agents-over-mcp).

## Status and limits

- **Tested on one phone.** Everything marked verified was checked on a Galaxy Z Fold6. If you use another phone, a [device report](https://github.com/RYOITABASHI/Shelly/issues/new?template=device-report.yml) helps a lot.
- **Offline covers chat and writing.** With airplane mode on, chat, a run started by hand and a scheduled run on a locked screen all finished on that phone. Coding agents and web research need a network.
- **A small model makes small-model mistakes.** Check what it writes before you use it.
- **"Local" chat stays on the phone**, even if you saved a cloud API key. You can let it use the cloud in **Settings → Agents**; the pane then reads **Local+Cloud**.
- **Schedules depend on the maker.** Some phones freeze background work. Allow Shelly to ignore battery optimization, and check the first few runs.
- **Run records are not tamper-proof.** The **Activity** tab in Agent Runs lists them in one place, but a program running inside Shelly could change the files.

What has been verified, and when: [docs/STATUS.md](docs/STATUS.md) · Everything else we know is imperfect: [Known limitations](docs/REFERENCE.md#known-limitations)

## Optional extras

None of these are needed for the core. Some will move out of the main app into separate extensions.

- **Coding agents in the terminal.** [Codex](docs/REFERENCE.md#sign-in) is included and uses your ChatGPT sign-in. [Claude Code](docs/REFERENCE.md#claude-code) installs with `claude-install`. When Shelly runs them as agent steps, their commands go through the gate.
- **Remote control from ChatGPT.** `shelly codex pair`. Read the note under [How it stays safe](#how-it-stays-safe) first.
- **Operating other apps.** Through [ClosePaw](docs/REFERENCE.md#external-agents-over-mcp), a separate app. Shelly asks before handing a task over.
- **Phone features for scripts.** [`shelly device`](docs/REFERENCE.md#phone-features-from-the-shell): battery, clipboard, notifications, speech, share.

## Learn more

[Manual](docs/MANUAL.md) · [Reference](docs/REFERENCE.md) · [Features](docs/FEATURES.md) · [Architecture](docs/ARCHITECTURE.md) · [Changelog](CHANGELOG.md) · [The story behind Shelly](docs/STORY.md)

**Privacy.** Shelly has no analytics, crash reporting or usage tracking. API keys are kept in Android's encrypted storage. [More](docs/REFERENCE.md#privacy)

**Contributing.** Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

**Support.** Shelly is a solo, self-funded project by RYO ITABASHI. A star helps people find it, and you can [buy me a coffee](https://buymeacoffee.com/ryo1221).

## License

[GPLv3](LICENSE) — Copyright (c) 2026 RYO ITABASHI

This project includes code derived from [Termux](https://github.com/termux/termux-app): the `terminal-emulator` and `terminal-view` libraries, licensed under the Apache License 2.0 (the Termux app as a whole is GPLv3).

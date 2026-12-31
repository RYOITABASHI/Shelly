# Changelog

All notable changes to Shelly are documented here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Dates are in
`YYYY-MM-DD`. Shelly uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- The **Open** link under a run's result now says "current file". It opens the file as it is now, not a copy from that run.

## [8.5.0] - 2026-12-30

### Before you update from v8.4.1

- **Back up first** in **Settings → Backup & restore**. Agents, snippets, memory and skills stay on the device, but several features are gone (see Removed).
- **The microphone is no longer used.** Use your keyboard's voice input.
- **MCP over the same Wi-Fi stops working until you allow it.** If the MCP server was on, it moves to "Also over Tailscale". To change it, run `shelly config` in a terminal and open **Agents → MCP: Who can connect**.
- **Agents that reply to messages (`dm-reply`) stop sending.** They stay in your list and ask you to choose another action.
- **"Local" chat stops using the cloud.** It answers on the phone only, even if a cloud key is saved. You can allow the cloud again in **Settings → Agents**.
- **Themes other than Case File become Blue.** The terminal colors follow the theme, and the separate terminal color, CRT and sound-set choices are gone.
- **Profile learning and the Nacre keyboard bridge are turned off once.** You can turn them back on in `shelly config`.

### Added

- **Open the page an agent made.** When Codex or Claude Code makes a page or another file Shelly can show, and names it, a link under the result opens it. If one pane fills the screen, the file opens full screen too, and closing it brings the pane back.
- **Activity.** A tab in Agent Runs lists what agents, MCP clients, the scheduler and STOP ALL did, what was refused, and why. Continuous mode, STOP ALL and MCP commands now leave records too.
- **Approval when Shelly is closed.** A command or file write that arrives over MCP brings Shelly to the front if it may display over other apps. Otherwise, or when the phone is locked, a notification appears. The notification shows no command and cannot approve anything.
- **Choose who can reach the MCP server:** this device only (default), also over Tailscale, or also from the same network.
- **More MCP operations.** A client can place one file in the home folder or a registered repository, or register an agent. Both ask on the phone unless you chose "always allow", and an agent registered this way cannot write files or send anything. They belong to **MCP: Allow typed operations**, which is off by default; if you already turned it on, they are available after the update. If you allowed commands and writes, clients can also ask to install an APK, change article-pipeline settings and control Shelly's own services, with your approval.
- **Interrupted runs are recorded** for agents that run on the local model or in several steps. A run that Android killed, or that hung, is found later and closed with a reason. A single Codex or Claude Code job is not covered yet.
- **Launcher integration (off).** A launcher app you register can hand instructions to Shelly. Until you register one, every caller is refused.

### Changed

- **New writing agents run on this phone by default.** Once a local model is installed they need no network, account or key. Without one, Shelly picks a cloud service or Codex as before. Work that needs files, commands or live information keeps its engine, and so do existing agents. The Local LLM setting is on for new installs.
- **The approval dialog is in plain language.** One sentence says what the caller wants to do, followed by the consequences and the exact command.
- **Results appear when a run ends,** not at the next periodic sync.
- **Two themes, no decorative effects.** Case File and Blue remain. Wallpaper, opacity and text size settings are unchanged.
- **Files are read-only in the viewer.** Edit them with an agent or a terminal editor.
- **Codex 0.174.0 is bundled** and is what agents run. The Builds screen offers newer versions for the terminal.

### Fixed

- **Codex can write and check an ordinary web page.** The gate read the page's text as commands and refused it.
- **Codex updates work again.** Newer versions need OpenSSL 4, which now arrives with the update. Versions of Shelly already installed get this too.
- **One request with commas stays one job,** and a tool named in the sentence is used for the whole job.
- **"Every night at 11" is 23:00 and 「毎晩2時」 is 02:00.**
- **A one-time job stopped midway says so** instead of "Done". The result lists commands that were refused.
- **Terminal typing and pasting.** With some keyboards the last characters were held back until you tapped the screen; Enter now sends them. Pasting into programs such as Claude Code no longer adds stray characters.
- **A rare freeze that blocked chat and the agent list for up to two minutes is fixed.**
- **An agent settings file damaged by a crash is repaired** instead of failing every run.
- **The layout follows folding and display size changes.**

### Security

- **STOP ALL covers MCP.** Commands and file writes are refused while it is on, and ones already running are stopped.
- **A hidden outside path is caught.** Quoting inside `bash -lc '…'`, and variable or brace spellings of `..`, could make a path outside the workspace look like one inside it, so the command ran without asking.
- **The `shelly://clipboard` link is gone.** Any app or web page could use it to overwrite the clipboard. A development-only hook that let adb type into Shelly is gone too.
- **Permissions.** Shelly no longer asks for the microphone. It now declares full-screen notifications, used to show some MCP approvals over the lock screen; approving there needs an unlock.

### Removed

- Voice chat, voice input and Gemini Live
- Message reply (DM pairing) and the Telegram inbox. Posting results to Telegram still works.
- Antigravity CLI support, the Ask pane and the GitHub Codespaces helper
- `shelly teach` and `shelly workflow`. Saved workflows stay in `~/.shelly/workflows` as ordinary scripts you can run with `bash`.
- Tailcat file transfer. Files you received stay in `~/tailcat-inbox`.
- `@team`, the MCP client settings screen, chat greetings and automatic chat notes. Saved notes stay in Memory.
- Editing files with AI from the viewer, and the unused settings and `@` commands below

On first launch Shelly also deletes what these features left behind: the Telegram bot token, the message-reply pairings, the GitHub token and settings of the Codespaces helper, unfinished `teach` recordings, Tailcat's connection state and tool pack, and the downloaded Antigravity CLI. Antigravity's sign-in files are not touched.

#### Removed settings and commands that had no effect

- **Features that did nothing or could not be reached.** The unused GPU
  terminal renderer, the old block-terminal shell and setup wizard, the A2A
  server (off by default, one read-only skill), the plugin registry, the unused
  Gemini sign-in helper, the `@git`, `@open`, `@browse`, `@codex`, `@plan`,
  `@arena`, `@battle`, `@compare`, `@actions` and `@ci` prefixes (they had no
  handler), and dormant internal modules.
- **Settings with no effect.** Command Safety, CLI Approval Level
  (Auto-approve), Experience Mode, AI Interpreter and Realtime Translate. No
  protection changes: agent commands are always judged by the approval gate,
  which never read these switches.

## [8.4.1] - 2026-11-19

Documentation only. See the [release notes](https://github.com/RYOITABASHI/Shelly/releases/tag/v8.4.1).

## [8.4.0] - 2026-11-19

Approval switches for MCP, and draft and audit read tools. See the [release notes](https://github.com/RYOITABASHI/Shelly/releases/tag/v8.4.0).

## [8.3.0] - 2026-11-17

MCP integration. See the [release notes](https://github.com/RYOITABASHI/Shelly/releases/tag/v8.3.0) for the full list.

### Added

- **`claude-install`.** One command, or one tap in the Builds screen, and
  `claude` runs. The device fetches the official, unmodified Claude Code from
  Anthropic (signed manifest, SHA-256) and the glibc libraries from Termux
  (signed index). Shelly does not bundle or redistribute either.
- **Claude Code and Antigravity stay current.** Versioned installs with
  `current`, `previous` and a hold on failed versions. The Builds screen now
  shows all three CLIs, with update and go-back buttons, and an optional update
  at app start on Wi-Fi (off by default). Their built-in updaters are off.
- **Article pipelines from your own config.** A scheduled long-form chain
  (research, write, review, revise, save a draft) built from
  `~/.shelly/agents/article-pipelines.json`, with your own prompts, engines,
  schedule and folders. Shelly ships none. See
  [docs/article-pipeline-config.md](./docs/article-pipeline-config.md).
- **After-draft hook.** If `~/.shelly/agents/after-draft-hook.js` exists, it runs
  once after a long-form draft is saved, and it cannot affect the run.
- **`shelly save-draft`.** Queues an article for the Shelly-trusted ClosePaw
  build. At the next unlock you approve the waiting drafts in one notification,
  and ClosePaw saves them in the note or Substack web editor. Nothing is
  published. See [docs/article-pipeline-config.md](./docs/article-pipeline-config.md).

- **The MCP server comes back on its own.** With the MCP server enabled in
  Settings, it now starts after a reboot or an app update without opening
  Shelly, under a foreground service with a persistent notification, and is
  restarted if it stops. Turning the setting off stops it and keeps it off.
  While Shelly is closed, exec/write requests still wait for your approval in
  the app (and time out); reads from the signed snapshot and `git_status` work.

### Changed

- **Typed and pasted text stays out of the logs.** The terminal logged the start
  of each paste, IME text and commands to logcat. It now logs lengths and event
  names only, and an agent worker needs your OK to read logcat.
- **Requests that say "compare" or name a model use normal routing.** They no
  longer turn into a fixed two-model evaluation. Existing agents on that tool
  keep running, with a generic prompt.
- **Shelly no longer adds sample agents.** The seeded content agents and their
  templates are gone, and running an agent no longer creates a project folder.
  Nothing already on your device is removed.
- **Sample agents added by older versions are turned off once on update**, and
  stay in your agent list to turn back on or delete.
- **Claude Code agents run a reviewed version only.** An update never changes
  it. `claude-install --agent` installs it; without it, a Claude Code agent step
  stops and says so.

## [8.2.0] - 2026-11-03

### Added

- **Agent roles.** Reusable named roles with an engine (Codex CLI, Claude
  Code, local LLM or an API provider), instructions, a workspace and a
  run-without-approval level. Create, edit, list and delete them in plain
  chat ("make a reviewer role using Claude Code that reviews code for bugs
  and security issues", "list my roles", "delete the judge role"); each
  change is echoed back and saved only after you type OK. Antigravity is
  never accepted as a role engine.
- **`@agent` requests are assigned to roles.** A request that names no
  tool is matched to your roles and shown as `[role · engine]` lines in the
  confirm text. "without roles" turns this off for one request; naming a
  tool skips it.
- **Review loop.** An implementer step followed by a reviewer runs as
  implement → review → revise, up to 2 rounds, and stops early when the
  review answers `VERDICT: PASS`.
- **Compete.** "have both implementers build ... and compare" runs 2–3
  implementer roles in parallel, each in its own folder (`~/demo/a`,
  `~/demo/b`). A judge role compares them as "Candidate A/B" without engine
  or role names and answers `WINNER: A|B|TIE`.
- **Claude Code as an agent worker.** The official Claude Code linux-arm64
  (glibc) binary, staged under `~/.shelly-runtime/claude-glibc/`, runs
  through a userland loader without modification; plain `claude` starts
  it in the terminal. Agent steps can be pinned to Claude Code next to
  Codex; its Bash, Read, Write and Edit tools go through the same gate as
  Codex, and web, Task, MCP, hooks and user settings are off. The sign-in
  URL opens only on tap. Settings > Anthropic API Key is used when set;
  otherwise attended runs use the signed-in subscription and unattended
  runs follow Settings > Claude subscription for unattended runs.
- **Parallel CLI steps.** "Right now, in parallel, using Codex ..., using
  Claude Code ..., then combine ..." runs the Codex and Claude Code steps
  at the same time through the PlanSpec executor (at most 2 CLI workers,
  1 per engine; one after another when another agent is running or
  Android's process headroom is low).
- **MONITOR pane.** A camera-wall view of a live agent run: one channel
  per step (named after its role, with `·R2` for review rounds), provider,
  progress, tokens and cost (yen in Japanese, dollars otherwise), pending
  approvals, and a MAP view of the steps. A MAP team can be registered as
  an agent through the normal chat confirm. Tapping a channel lets you
  switch that step's provider mid-run.
- **MONITOR home-screen widget** (4x3 and 4x2) with live run data. It
  updates only while a run is active and opens MONITOR on the tapped
  channel.
- **Run without approval** (per agent, default OFF), with two levels.
  *Standard* auto-approves pure reads and writes inside the agent's
  workspace. *All* (only when you type "run fully without approval" in
  chat, attended runs only, and never for agents that read web, URL or
  notification input) also allows file work in the workspace, home and
  `$TMPDIR`, and read-only syntax checks (`node --check`, `python3 -m
  py_compile`, `bash -n`). Both still ask for running scripts, network,
  secrets, Shelly runtime paths and anything that creates a link. Each
  auto-approval is written to the agent's chat. The level is kept in
  Keystore-backed storage, bound to the agent definition.
- **Approve by typing.** Pending agent approvals are posted in the agent's
  chat and in MONITOR; type OK / NO, or `ok <hash>` when two are waiting.
  An attended CLI step waits up to 10 minutes for an answer.
- **Workspace from the request.** When the paths in a request share one
  folder in the home (for example `~/demo/a.html` and `~/demo/b.html`),
  that folder becomes the agent's workspace and is shown in the confirm
  text.
- **Continuous mode.** "keep going until I stop it" runs an agent as short
  iterations with a cooldown, stopped by Stop, STOP-ALL, 50 iterations, 24
  hours, 3 failures in a row or a daily paid-API budget (default 0).
- Parallel steps can be written in plain language ("in parallel",
  "同時に"), and a single step's provider changed by chat ("make step 2
  Codex").
- Agents with no schedule are kept as manual agents instead of asking
  when to run them.
- Pane swap: a header button exchanges two panes without restarting the
  terminal or clearing the chat.
- `agy-install` / `agy` for Google's Antigravity CLI (SHA-512 checked).
  Settings > Front agent can open the `agy` or `claude` TUI in the first
  terminal tab. Shelly never runs Antigravity from agents or schedules.

### Changed

- "Save as skill?" is asked as a chat line after a successful run; reply
  "save skill" to save. No dialog.
- Codex file-change approvals (`apply_patch`) go through the gate instead
  of failing the step.
- An attended step pinned to Codex or Claude Code runs only on that CLI; a
  failure is reported instead of switching to another engine.
- MONITOR shows Codex step token counts, and "—" instead of "0 tok" when a
  step reports none.
- STOP-ALL now stops chains and executor runs already in progress, not
  only future alarms.

### Fixed

- MONITOR no longer shows "stuck?" for a Codex or Claude Code step that is
  still working (10-second heartbeat).
- The in-app updater deletes old downloaded APKs (about 660 MB each), which
  had been accumulating.
- Approval requests of deleted agents are dropped instead of re-notifying
  on every launch.
- A run-without-approval draft approval no longer fails with "reply did
  not match the pending request".
- Pasting an OAuth code into Claude Code's sign-in arrives intact.
- The terminal starts with `PWD` spelled like `$HOME`, so tools no longer
  see the home folder under two paths.
- An attended run keeps going when Shelly is closed or the phone is folded:
  waiting for the result no longer counts the time the app was in the
  background, and "run without approval" answers and approval
  notifications keep working while it is backgrounded (Samsung stops app
  timers in the background; a native tick drives them instead).
- MONITOR shows the final state of a "Right now" run that finished while
  Shelly was closed, instead of freezing on the step it last saw.
- A run stopped by STOP-ALL is reported as stopped in chat, not "Done.".

### Security

- The gate recognizes network tools hidden by shell quoting (`cu''rl`,
  `"c"url`, `$'\x63'url`, `w\get`) and asks before running them.
- The gate boundary-checks paths attached to options (`-t/sdcard/x`,
  `--file=...`) and redirects written without spaces (`echo x>/sdcard/y`).
- Quoted heredoc bodies (`<<'EOF'`) are treated as data, so a file written
  with `cat > f <<'EOF'` is not flagged as indirect execution; function
  definitions are refused.
- Auto-approval never covers commands that can create links (`ln`, `cp
  -s/-l/-a`, `patch`, several `git` subcommands) or paths with `..`, and
  probes existing links in every path it allows.
- The "all" level reads commands with a quote-aware shell lexer, and the
  worker environment drops `NODE_OPTIONS`, `BASH_ENV`, `ENV`, `CDPATH` and
  `PROMPT_COMMAND`.
- Only text typed in the chat composer can answer an approval; voice
  transcripts cannot. The ask shown is built from the same request bytes
  the notification uses and is refused if they change.
- `roles.json` is sealed by a hash in Keystore-backed storage; a changed
  file disables roles until reset. Role levels live only in that storage,
  an agent gets the lowest level of its roles, and CLI steps cannot write
  the roles file.
- Savepoints no longer turn `$HOME` into a git repository, and the secret
  scan catches segmented keys and `KEY=value` env-file tokens.

## [8.1.2] - 2026-10-29

### Added

- **`shelly device`.** Phone features for scripts, agents and Codex, built
  in (no add-on app): `battery` and `info` (JSON), `clipboard get|set`,
  `notify`, `toast`, `vibrate`, `tts` and `share --file|--text`. Calls are
  rate limited, every clipboard read shows a notice, agents need a human
  to approve clipboard reads, and only non-hidden files in home or
  `/sdcard` can be shared (a snapshot is shared, never the original path).
- **Codex knows about Shelly.** Shelly keeps a managed section in
  `~/.codex/AGENTS.md` telling Codex this is an Android phone, to use
  `shelly closepaw --wait` for tasks in other apps, that only the owner can
  approve, and how to report outcomes. Text outside the section is never
  touched; a `<!-- shelly-codex-guide: off -->` line opts out.
- `shelly closepaw status [<requestId>]` reads a hand-off's state or result
  later, so a result is not lost when the ChatGPT turn ends first. Every
  hand-off prints its request id.
- `shelly codex untrust <dir>` removes the trusted entry for a folder.
- **Settings > Regenerate MCP Token.** The old token stops working at once:
  the server restarts, open connections are dropped, and pending requests
  made with the old token are cancelled.
- **Settings > Codex Login > Sign out of Codex.** Stops ChatGPT remote
  control first, then runs `codex logout`.
- `shelly install --list`, `shelly uninstall <pack>`, and a "available:
  shelly install <pack>" hint when a pack tool is missing. Pack archives
  are pinned by sha256 per build and checked before an atomic install.
- `shelly doctor --report` prints a paste-ready device report for the new
  device-report issue form.
- [Obtainium](https://github.com/ImranR98/Obtainium) support: each tagged
  release now carries the APK built from its tagged commit.
- `docs/revoke-access.md` (and Japanese) explains how to turn off and
  revoke every access surface; `docs/press-kit.md` lists facts and a test
  plan for reviewers.

### Changed

- Every non-success ClosePaw outcome (waiting, rejected, expired, failed,
  lost, untracked) is printed as "NOT done" or "UNKNOWN" with a non-zero
  exit code, never as done.
- A malformed `shelly closepaw status ...` is a usage error, never a
  hand-off.
- Releases fail before publishing if a recognizable secret, private key or
  keystore is found in the source tree, the APK or the Codex runtime.

### Fixed

- `shelly closepaw --help` no longer becomes a hand-off with the goal
  "--help".
- `shelly closepaw --wait` keeps a ChatGPT remote-control turn waiting
  until the result arrives.
- `shelly doctor` reports Shelly's own version, notification permission
  and battery-optimization state, and works from scripts and Codex shells.
- The Case File theme's cursor and sound are paired only on a real switch
  into that theme.

## [8.1.1] - 2026-10-16

### Added

- **Keep ChatGPT connected.** Settings > Codex Login can keep the Codex
  remote-control host running in Shelly's foreground service, so ChatGPT
  reconnects by itself after app restarts, updates, reboots and network
  changes. It can only be turned on in Settings (the shell can turn it
  off: `shelly codex autostart off|status`), and it stops on Disconnect,
  STOP-ALL, or when notifications are off.

### Changed

- `shelly closepaw --wait` / `wait <reqId>` return after 100 s by default
  (exit 124 with the exact command to keep waiting), so a ChatGPT turn
  never times out while the user is approving on the phone.
- Perplexity notes renumber citation markers onto the Sources list, and
  cited sources are always listed. Deep-research results drop inline
  markers (their numbers do not match the sources Perplexity returns) and
  keep the Sources list.

### Fixed

- Codex remote control could fail with "No such file or directory (os
  error 2)" when started from a script or the autostart host.
- "Every day at HH:MM, ..." no longer becomes an extra chain step.
- A saved skill is no longer reused for a materially different request.
- Repeated citation markers such as `[1] [1]` are collapsed.
- Bundled binaries are refreshed once per app start instead of on every
  command.

## [8.1.0] - 2026-10-15

### Added

- **Drive your phone from ChatGPT.** `shelly codex pair [--background]`
  hosts Codex remote control so the ChatGPT app can run commands in
  Shelly (Experimental; trust prompt, host name, pairing-code expiry,
  background host).
- **ClosePaw hand-off.** `shelly closepaw "<goal>"` hands a phone task to
  ClosePaw. With the Shelly-trusted ClosePaw build (signature-pinned to
  Shelly) it runs on a background virtual display without opening
  ClosePaw. Every hand-off needs one approval on the phone (notification
  with device unlock, or `approve <hash8>` in Shelly chat); ChatGPT/the
  terminal can never approve it.
- **Results come back.** `shelly closepaw --wait "<goal>"` and
  `shelly closepaw wait <reqId>` block until the user approves and
  ClosePaw finishes, then print ClosePaw's result (signature-, sender- and
  nonce-checked; result text is treated as data). Results return only when
  the Shelly-trusted ClosePaw build runs the task in the background;
  otherwise `--wait` exits 3 (hand-off only, no result).
- **Register agents from ChatGPT.** `shelly agent add "<request>"` drafts
  an agent from natural language; confirm once in Shelly, from the
  notification, or (for low-risk drafts) from ChatGPT with
  `shelly agent confirm <id> <hash8>`. A single approval can also cover
  the agent's ClosePaw steps.
- **Named tools stick.** "パープレで…" / "with Perplexity" pins that tool
  for single-clause agents and on scheduled runs. Autonomous-cloud consent
  now also covers Perplexity for research/collect-intent tasks (not only
  web-mandatory ones); such runs send an isolated prompt (the task text
  only — no memory, notifications or local context). Notification-triggered
  agents are excluded from this extension.
- **Encrypted backup & restore** (`.shellybak`, AES-256-GCM + scrypt) in
  Settings.

### Changed

- **Release signing.** Release APKs are now signed with a private key via
  APK Signature Scheme v3 rotation from the old debug key; Android 9+
  updates in place and keeps app data. See README → Signing-key rotation.
- Approving a ClosePaw hand-off from the notification no longer brings
  Shelly to the foreground (split screen stays intact).
- Agent output now follows the task's own language (or the output language
  the task explicitly asks for), regardless of profile/memory language.

### Fixed

- Bundled Python env exported for child scripts (Codex `python3`).
- `shelly` works outside the bash function via a native PATH shim.
- See the commit log for the full list of agent and ClosePaw fixes.

## [8.0.2] - 2026-10-13

### Added

- **Ask AI.** An "Ask AI" item in the terminal's text-selection menu quotes
  the selection into the most recently focused AI / Agent Chat pane's
  composer as a draft (never auto-sent, never into a masked input).
- **Teach mode and native `shelly workflow` commands.** `shelly teach
  start/stop/cancel/status` records the commands run in the PTY and turns
  them into `~/.shelly/workflows/<name>.sh` (failed and secret-looking
  commands dropped; on-device LLM conversion by default, cloud opt-in,
  rule-based fallback). `shelly workflow list/show/run/delete` replays or
  manages them in the current terminal.
- **Sourced briefings.** Multi-step chains with a web-research step carry
  Perplexity citations through every step in all three executors; uncited
  or unsupported claims are rewritten or dropped, a `## Sources` list is
  appended, and the run fails closed if nothing verifiable is left.
- **One-shot schedules** from natural language ("in 5 minutes", "at
  14:55", "tomorrow morning at 8am", 「5分後に」), on a single exact alarm,
  retired after firing, with reboot catch-up inside a 10-minute grace
  window and double-fire hardening.
- **Hand-off narration.** Multi-step runs post short step-to-step lines
  into the agent's own chat thread.
- **On-device speech-to-text** (keyless, Android `SpeechRecognizer`) as the
  `auto` fallback when no Groq key is set.
- **POLICY-001 agent safety rules** (flag OFF by default): natural-language
  ask/deny/draft-only rules, a read-only floor for runs the user didn't
  start, and a sealed trust ramp.
- **MiniCPM5-2B Q4_K_M** as an opt-in, Experimental local model, with a
  reproducible A/B eval; not adopted (router 83% vs 100%, native tool calls
  50% vs 88% against Qwen3.5-2B on a Z Fold6).

### Changed

- Unattended runs whose action is only a local `draft` or `notify` no
  longer wait for the manual approval tap; every other action type still
  does, and POLICY-001 rules take precedence.
- llama.cpp downloads are pinned to release b11433 with sha256
  verification (upstream `releases/latest` stopped shipping Android
  assets, breaking new installs and Repair).
- Theme switching is live across the app: `useTheme()` returns the active
  preset's palette, frozen module-level styles and hard-coded dark colors
  were converted, the terminal re-syncs its palette on attach, and first
  paint waits for the persisted preset (no boot flash).
- Pane layout reserves only the keyboard's real IME overlap; compact and
  standard widths use an overlay sidebar drawer.
- **Case File is the default theme** (color preset and app font) for new
  installs; existing installs keep their chosen preset.
- The block-history button no longer sits on top of terminal output: it
  idles faded, wakes on scroll or tap, and hides during text selection.
- **MCP server speaks spec 2026-07-28 as well as the older revisions.**
  Clients on 2025-03-26 / 2025-06-18 / 2025-11-25 keep the existing
  `initialize` + session flow (now echoing the client's requested version,
  answering `ping`, and ending sessions on DELETE); 2026-07-28 clients get
  the stateless flow — no handshake, per-request version and capabilities,
  validated `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name` headers,
  `server/discover`, and a cacheable `tools/list`. `run_command` /
  `write_file` still wait on the in-app approval on a single request; an
  experimental multi-round-trip mode (`SHELLY_MCP_MRTR=1`) is off by
  default. Hardening: constant-time token check, non-loopback `Origin`
  refused, and caps on pending approvals and legacy sessions.

### Fixed

- **python3 / node inside Codex.** Commands Codex runs now reach Shelly's
  bundled interpreters however they are launched — directly, through
  `env` / `timeout` / `nohup` / `xargs`, in pipes, or from a script —
  with `PYTHONHOME` / `PYTHONPATH` / `TZ` passed through. The exec wrapper
  forwards the caller's real environment, execs `/system` symlink shims
  directly, and `~/.bashrc` now drops `LD_PRELOAD` only in interactive
  shells (launches that must run without the wrapper still opt out
  locally).
- Codex starts in directories it does not trust yet (`--add-dir` is only
  passed with a writable sandbox), and `.bashrc` / `.profile` no longer
  break non-bash shells.
- Empty AI replies after an aborted stream, double submits on Enter in a
  multi-line composer, and cleared chat threads coming back.
- Browser pane: unreadable black address bar and a reload loop.
- "Open" on a saved agent output now opens a Markdown pane if none exists.
- The Case File boot flash could stick on screen after a theme remount.
- Z Fold6 cover screen: the right edge was clipped.
- In-app updater: downloads failed for a secondary Android user profile.
- Terminal text keeps a minimum contrast against the active theme.

## [8.0.1] - 2026-09-17

### Added

- **Case File theme.** A fifth color preset — cream paper, black hairline
  rules, modeled on old database-terminal UIs — alongside the existing
  neon presets, plus an independent app-font picker (Default / DotGothic16)
  decoupled from the color preset. Case File also gets its own retro
  polish: a pseudo-boot flash on switching in, wallpaper suspended while
  active, hard-shadow card borders, a blinking Save-badge LED, a breathing
  connection-status dot, char-by-char typewriter reveal for streaming AI
  replies, and a distinct confirm "stamp" sound.
- **Japanese localization for the Settings TUI.** `shelly config`'s section
  titles and field labels are now translated; longer descriptions are left
  in English for now, by design.
- **Persistent "running" agent notification.** A scheduled or manually
  triggered agent now posts a sticky notification for the duration of its
  run, dismissed when the run finishes, instead of only notifying once the
  result is ready.
- **Realtime voice (Gemini Live), opt-in.** A full-duplex voice mode,
  separate from the existing turn-based VoiceChat — continuous mic capture,
  spoken replies streamed back with server-side interruption handling.
  Requires a Gemini API key; unlike text elsewhere in the app, audio
  through the Gemini Live API is billed per-token even on a free-tier key.
- **A2A server, opt-in.** A local [Agent2Agent protocol](https://a2a-protocol.org/)
  endpoint (Agent Card + JSON-RPC) exposing a read-only `list_agents` skill.
- **MCP server, opt-in.** A local, bearer-token-authenticated
  [Model Context Protocol](https://modelcontextprotocol.io/) endpoint
  exposing four read-only tools (`read_terminal_output`, `git_status`,
  `list_agents`, `list_repos`) for a desktop MCP client such as Claude
  Code or Claude Desktop. Two more tools — `run_command` and
  `write_file` — followed behind a separate **MCP: Allow exec/write**
  setting (off by default): every call blocks on an in-app approval
  modal (fail-closed, auto-denied after 90s if nobody answers), and a
  CRITICAL-risk command is refused outright regardless of approval.
  On-device end-to-end tested against a real Claude Code / Codex MCP
  client, including finding and fixing three bugs the read-only tools
  alone hadn't surfaced: a stale-session-id crash in
  `read_terminal_output`, a `write_file` write failure (needed a
  `file://` URI), and a serialization bug where one pending approval
  blocked the entire request queue — including trivial read-only calls
  — for up to 90 seconds.
- **Per-agent chat threads.** Tap "Chat" on a registered agent's detail
  popup to open a persistent AI Pane conversation scoped to that agent
  specifically — its own conversation key, its own memory recall (the
  same reader a scheduled run already uses), its own identity in the
  system prompt, and its own thread-switch notice, all parallel to how
  the Shelly companion persona already has one continuous shared thread.
  On-device verified: opens a dedicated pane with a separate, empty
  thread from the companion, and answers messages sent to it.
- **Conversational API key setup.** Any AI Pane conversation — the
  companion, an explicit-provider pane, or a per-agent thread — can now
  connect a provider ("connect me to Gemini") without leaving the chat.
  The key is asked for inline, masked in the stored conversation the
  moment it's typed (never persisted in plaintext, never sent to any
  LLM), and saved through the exact same path Settings' own API Keys
  screen uses. On-device verified end-to-end.

## [8.0.0] - 2026-08-31

### Added

- **"Shelly" as a persistent companion.** The default local-persona AI Pane
  now presents as one continuous companion named Shelly instead of a
  provider-branded chat — no per-message provider tag on its replies (the
  bound provider shows in the pane header instead). Its conversation follows
  you across AI panes and provider switches, with a short carry-forward of
  recent context into the destination thread on a switch, and companion-first
  Sidebar/Settings defaults (Tasks/Skills expanded, developer sections
  collapsed under one **Developer** row).
- **Companion journal.** Every conversation auto-distills into a
  `_companion`-scope memory note on each provider switch (on-device, no
  confirm turn required), relevance-scored and capped at recall time,
  browsable/editable/deletable from Settings → Companion Memory.
- **Sub-agent fan-out (`parallelGroup`).** A multi-step agent can declare
  branches that run in an isolated context from each other, aggregate in
  declared order, and — for unattended PlanSpec runs — actually dispatch
  concurrently (3-branch semaphore, locked shared capability budget),
  mirroring Hermes's sub-agent delegation model.
- **Skill self-improvement.** A resolved failure → success cycle
  deterministically promotes the caution into the skill body; attended runs
  ask for confirmation, unattended runs auto-apply with a one-tap revert.
  Paired with a conservative skill curator (duplicate-merge proposals,
  promotion, archival) and the skills catalog expanding from 4 to 21
  importable recipes.
- **Memory recall upgrades.** BM25 + recency-decay scoring for skill/memory
  recall, plus an optional embedding-based re-rank end-to-end when a local
  embedding-capable model is running.
- **Agent action Undo.** A run whose only action is a `draft` write into the
  local `agent-output` workspace can run optimistically (auto-savepoint →
  execute → one-tap "元に戻す" on the result) instead of blocking on
  pre-approval — narrowly scoped, opt-in, off by default.
- **Browser-pane agent action.** An agent can click, fill, or extract text
  from the page already open in a Browser pane — a closed operation set (no
  navigation, no arbitrary script injection), gated to an explicit
  page-URL allowlist and a per-action approval tap every time.
- **Nacre Bridge.** While Shelly is foregrounded, it shares sanitized live
  terminal context (cwd, git branch, a handful of safe recent-command terms)
  with the author's own Nacre Android IME so its kana-kanji conversion can
  lean toward what you're actually doing.
- **AI → Terminal insert.** Any AI-chat reply's fenced ` ```bash ` block gets
  an **Insert** button — tap it and the code lands in the focused Terminal
  pane's input line (no auto-Enter), opening a new terminal and queuing the
  insert if none is open.
- **X (Twitter) social-post connector** and simultaneous multi-platform
  posting from a single agent utterance ("post this to Bluesky and X").
- **OpenRouter** wired into the agent executor (attended-only).
- **Agent Runs pane and Memory Workbench pane.**
- **Optional tool packs** — dormant, on-demand infrastructure for
  downloading extra CLI tools after install instead of bundling everything
  up front.
- Widget agent registration gained voice input and an opt-in no-confirm
  fast path (`Widget No-Confirm Register`, off by default).

### Changed

- The default per-run action-approval mode flipped to **manual** (a human
  "Runtime Review" tap is now required by default for draft/notify/webhook/
  cli/intent/dm-reply actions; opt back into auto-approve in Settings).
- Settings split into companion-relevant and developer surfaces, with a
  single **Developer** row leading to Doctor/Integrations/Webhook
  Allowlist/Scouter/Reset.

### Removed

- **`app.act` (cross-app UI automation via Android Accessibility Service).**
  Implemented as an experimental Phase 1 on 2026-08-29 (LINE messaging and X
  posting, driven through a package-allowlisted recipe walker), it was
  removed entirely two days later after on-device testing surfaced three
  distinct structural bugs in one session — a cold-start timing miss, a
  matcher that could ambiguously bind to multiple screen elements, and a
  fundamentally unfixable focus-stealing bug in the recipe-capture UI
  (tapping Shelly's own Capture button hands Android's foreground-window
  focus to Shelly before the Accessibility Service can read the target
  app's screen). Accessibility-driven UI automation proved structurally
  fragile against any change in the target app's own screen, even scoped to
  just two apps. `AGENT_SCRIPT_VERSION` / `CURRENT_SCRIPT_VERSION` bumped to
  59 in lockstep so a stale on-disk script from a previously-registered
  autonomous `app-act` agent fails loudly on its next run instead of hanging
  on a silently-dropped approval request. Reviewed independently by Fable5
  and Codex, no P0s found. Social-post connectors (including X) remain the
  supported way to publish an agent's output to another platform.

### Fixed

Security and correctness fixes from this window's extensive on-device QA
passes, among many smaller ones: unattended agents now fail closed on a
rollback secret scan and on a secret-bearing skill body; command-safety
scanning is quote-aware; boundary-policy lexical bypasses are closed;
notification-triggered agents disclose an unset sender allowlist instead of
silently accepting any sender; several Settings-panel scroll/gesture
conflicts (opacity sliders and a percent-height ScrollView eating vertical
scroll gestures) were root-caused and fixed across multiple rounds; the
Sidebar's "+ Add Repository" self-heals after a focus race that could leave
its modal window stuck invisible; `tryAddRepo` no longer fail-opens on a
ghost/non-git path; and a new single-source-of-truth schema-parity test
(`__tests__/agent-action-type-schema-parity.test.ts`) now catches any future
drift between the TS, Kotlin, and bundled-JS copies of the agent
action-type allowlist before it can silently ship again.

### Note

This is a "highlights" reconstruction, not an exhaustive log: 352 commits
landed between the `v7.5.5` and `v8.0.0` tags, most of them as part of a
parallel-squad, on-device-QA-driven development style (many small
`fix`/`docs(deferred)` commits per feature) that this file didn't keep pace
with in real time — the same gap `v7.0.0`'s entry above already
acknowledges for its own release window. `docs/superpowers/DEFERRED.md` is
the detailed, contemporaneous engineering log this project actually
maintained throughout this period, including every Fable5/Codex review
round and on-device verification result.

## [7.5.5] - 2026-08-03

### Added

- **LLM-led conversational agent registration ("Tier 3"), on by default.**
  When a request is ambiguous, an LLM now drives the rest of the
  clarification in its own words — asking one distinct follow-up at a
  time — instead of Shelly's older fixed one-field prompts, trying a fast
  cloud provider first (Cerebras, then Groq, if configured) and falling
  back to the on-device model, then the fixed-question flow, so a
  conversation never gets stuck. A request that turns out to need several
  ordered steps ("look this up, summarize it, then post it") is kept as a
  real multi-step chain — the same orchestration engine deterministic
  registration already used — instead of collapsing into one prompt.
  Every value the model proposes is still independently re-checked before
  being trusted (deterministic cron re-parsing, connector existence
  checks, and — for the separately-gated webhook/CLI action types — a
  verbatim-substring match against what you actually typed), and the
  human confirmation tap is never skipped. Toggle it off in
  Settings → Agents → LLM-Led Agent Registration.
- **X (Twitter) connector**: OAuth 2.0 PKCE connect, regular posts, and
  long-form Articles (draft → publish).
- **User-profile learning is now wired up.** Shelly observes command
  patterns, agent usage, and self-introduced facts on-device and folds a
  short summary into the AI Pane's system prompt to personalize
  responses. (This existed in code before but had zero callers — it now
  actually runs.)
- **Skills carry a failure hint.** A skill recipe that failed its most
  recent run surfaces a one-line caution the next time it's matched,
  cleared automatically once a run succeeds again. The recipe body itself
  is never auto-rewritten.

### Fixed

- **Cerebras's default model was silently 404ing on every call.** The
  hardcoded default (`qwen-3-235b-a22b-instruct-2507`) had been removed
  from Cerebras's own model catalog; switched to `gpt-oss-120b` across
  every call site. Also added `reasoning_effort: 'low'` where a small
  token budget made truncation-by-reasoning a real risk, and added a
  success-path log line for Cerebras/Groq calls (previously only failures
  were logged, making it impossible to tell which provider actually
  answered from the logs alone).
- **`shelly <subcommand>` failed with `Permission denied` in the
  terminal** (bug #166) — a regression from a preload change; routed
  through the same linker64 wrapper every other bundled binary uses.
- ConfigTUI's bottom sheet could collapse to header-only on tap (a Yoga
  flexbox sizing trap).
- The local model could repeat an already-answered clarifying question
  verbatim, or lose all conversation progress when the 5-turn cap was hit
  — both now fall back cleanly to the fixed-question flow without
  discarding what was already understood.

## [7.5.0] - 2026-07-29

### Added

- **Scouter widget can register a brand-new agent, not just run an existing
  one.** Typing `@agent ...`-shaped text into the widget's ASK box now hands
  off through the app's deep-link queue into the AI Pane's own
  `parseAgentCommand`/confirm-card flow, instead of landing as a literal
  Codex prompt (which is what happened before — silently, with no agent ever
  registered). An explicit opt-in setting (`Widget No-Confirm Register`,
  off by default) lets this path skip the confirm card and register
  immediately with a post-registration notification, without touching the
  AI Pane's own always-confirms default.
- **Voice input for the widget's ASK dialog**, via Android's built-in speech
  recognizer — recognized text populates the field for review, never
  auto-submits.
- **OpenRouter** is wired in as an attended-only AI Pane provider (Settings
  API key field, `@openrouter` mention, streaming dispatch). Unattended
  agent runs never route through it.
- **Agents can remember and reuse what worked.** Successful runs leave a
  memory note the agent recalls later; multi-step successes distill into
  a reusable skill that gets matched and replayed for similar requests.
  Unattended successes of remembering agents auto-save a skill with a
  post-hoc deletable notification instead of an interrupting prompt.
- **Cross-agent shared memory**, gated behind an explicit natural-language
  trigger plus a confirmation step before anything gets written into every
  agent's shared context.
- Bilingual documentation: `README.ja.md` and `docs/MANUAL.ja.md` join
  `README.md` and the new `docs/MANUAL.md` (a full 9-chapter user manual).

### Fixed

- **Scheduled-run memory/skill capture never actually fired in production**
  — the hook lived in a code path (`loadAgentsFromDisk`'s `syncLogs: true`
  branch) that the app's one real startup call never used
  (`syncLogs: false`, intentionally, for a fast launch). Moved the capture
  call to `syncAgentRunLogsFromDisk`, the function actually driving the
  periodic/foreground-resume sync — a second instance of the same
  "implemented, unit-tested, zero production callers" bug class found
  repeatedly this cycle.
- **A skill-reuse re-run could permanently collide with its own chain lock**
  — a rehydrated multi-step skill plan was routed as a single-attempt run
  by the JS-side scheduler, whose native execution then got redirected to
  the PlanSpec chain executor; that executor's chain-lock guard couldn't
  tell the difference between "someone else's lock" and its own run's lock,
  and skipped every time, regardless of how long you waited.
- **Foreground-triggered notifications (e.g. the skill-save "delete" action)
  never displayed** — the module that registers `expo-notifications`'
  foreground display handler was never imported anywhere in the app.
- Several Japanese widget strings silently fell back to English
  (`scouter_ask_agent_chat_short` and others were missing from
  `values-ja/scouter_strings.xml`).

## [7.0.0] - 2026-06-27

### Added

- **Autonomous agents.** Plain-language `@agent` registration compiles to a
  real Android `AlarmManager` alarm — not a cron shim, not a foreground
  service — that wakes the phone screen-off and reports when it ran (or
  flags a missed run). Vague requests get a clarifying question about *what*
  before the app asks *when*.
- **Deferred-start scheduling** ("starting next week, check the news every
  morning") and a short correction window right after an agent is
  auto-registered.
- **Capability broker** — an allowlist-gated boundary for outbound network
  calls from unattended runs, plus an explicit `Autonomous Cloud` opt-in
  (default off) before a scheduled agent can spend a configured cloud API
  key unattended; it falls back to local/Codex otherwise.
- **Multi-platform delivery** — Bluesky, Discord, Slack, Telegram, Mastodon,
  Misskey, WordPress connectors, plus a generic webhook, configured once per
  platform and selectable per agent.
- **Scouter widget redesigned from a Codex monitor into an agent launcher**
  — RUN starts an already-registered scheduled agent through the same
  unattended execution gates a real alarm fire uses.
- Sidebar per-agent pause/resume, a RUNNING section with live progress, and
  a chat-native agent editing/confirm flow.

### Note

This release window (85 commits between the `v6.0.0` and `v7.0.0` tags,
514 total through the 7.5.0 work above) went undocumented here at the time
— `CHANGELOG.md` sat at `[Unreleased]` while the autonomous-agent system
was being built. This entry reconstructs the highlights after the fact;
see `docs/superpowers/DEFERRED.md` for the detailed, contemporaneous
engineering log this project actually kept up to date during that period.

## [6.0.0] - 2026-06-10

### Added

- **Interactive Scouter widget** — the home-screen widget is no longer
  read-only: tap **ASK** to inject a prompt into the bound Codex PTY, and
  answer Codex with **Allow / Deny** and numbered **1 / 2 / 3** choice pills
  that write straight to the terminal, with a stale-tap guard that re-parses the
  live screen before firing.
- **Live rate-limit + chronometer** — the widget surfaces a `RATE LIMITED`
  override the moment a usage limit hits, plus a self-ticking chronometer that
  counts down to the rate-limit reset (or up the running session) without a
  widget re-render.
- **Quota gauge** — a 5-cell remaining-quota bar (`5H` / `WK`) using filled/empty
  squares, green while healthy and glowing red once it drops to its last cell.
- **Derived Codex cost** — the USAGE line shows `$cost` derived from a bundled
  LiteLLM price table, since Codex emits no cost itself.
- **Per-category Codex notification channels** — approvals, choices, and errors
  arrive as heads-up alerts on their own Android channels (tunable from system
  settings), with one-tap **Allow / Deny** and **1 / 2 / 3** action buttons and
  the full request / menu text in the expanded view.
- **Two-line conversation + relative idle time** — the widget shows the last
  `YOU` prompt and `CODEX` reply, and the idle line reads `idle · 3m ago`.

### Changed

- **Release version bumped to 6.0.0** across Expo config, Android versionName,
  and runtimeVersion (versionCode stays git-derived).
- **Widget readability** — larger status / usage fonts, the lower row header
  renamed `MODEL` → `LOCAL` to stop colliding with the Codex `MODEL` token, and
  the token total labelled `TOK … used` to disambiguate it from rate `… left`.
- **Idle freshness** — a ~60s poll heartbeat keeps CPU / RAM / clock / footer
  current while idle, and the footer `updated` time now reflects the actual
  render, not the last event.
- **README** documents the interactive widget, the Agent Chat surface for the
  bound Codex, and the notification channels.

### Fixed

- **Fold display relayout hardening (v6.0.0 build 1510)** — the React safe-area
  provider no longer seeds stale initial window metrics, and the Android
  MainActivity now requests a root relayout after configuration, focus, and
  resume events. This targets the intermittent main-display to cover-display
  switch where Shelly could remain squeezed into the previous window bounds.
- **Widget ASK cold-start hardening (v6.0.0 build 1507)** — when a widget
  prompt is submitted while no Codex session is running, Shelly now retries the
  native PTY launch command directly (`clear && codex`) instead of relying only
  on a pending TerminalPane write. This keeps the no-Codex/no-Agent-Chat widget
  path from landing in Agent Chat with "No Codex session observed" and no
  command entered.
- **Updates modal overflow hotfix (v6.0.0 build 1505)** — fixed horizontal
  right-clipping on Fold layouts by opening Updates as a top-level modal and
  tightening shrink/wrap constraints for long update labels, toolbar buttons,
  and release action rows.
- **Updates screen could hang forever on "Checking…"** — the GitHub fetch body
  read was unbounded after the response headers arrived; the whole refresh is
  now bounded by a timeout so it always completes.
- **LOCAL offline row contradiction** — the health line said "no endpoint" while
  the metrics line still showed `END :11434`; offline now reads `Offline` +
  `LOCAL PROBE <ports>`.
- **Duplicated status signal** — the `[OK]` / `[--]` indicator no longer appears
  on both the status line and the top-right badge.

## [5.3.1] - 2026-05-14

### Changed

- **Release version bumped to 5.3.1** across Expo config, package metadata,
  Android versionName/versionCode, and runtimeVersion.
- **Local LLM catalog refreshed** — Qwen 3 8B Q4_K_M is now the recommended
  high-quality model for high-end Android/foldable devices, while Qwen 2.5
  1.5B remains the low-memory fallback.
- **README and release-surface docs synced** with the supported CLI posture:
  Claude Code and Codex are the supported foreground CLIs, Gemini CLI remains
  Experimental, and AI Pane/background automation uses explicit API providers.

## [5.3.0] - 2026-05-14

### Added

- **Supported Codex CLI login path** — bare `codex` now routes through
  Shelly's device-code wrapper when `~/.codex/auth.json` is missing or
  invalid, opens the in-app Browser Pane, writes credentials with private
  file modes, then launches the normal Codex TUI. Device validation shows
  `codex-exec 0.130.0` and GPT-5.5.
- **Release-surface documentation** — README, CLAUDE.md, AGENTS.md, and
  GEMINI.md now explicitly distinguish supported foreground CLIs,
  API-backed AI pane/background providers, and Experimental Gemini CLI.

### Changed

- **Release version bumped to 5.3.0** across Expo config, package metadata,
  Android versionName/versionCode, and runtimeVersion.
- **Claude Code subscription boundary tightened** — Claude Code remains a
  foreground user-controlled terminal CLI. AI Pane and background agents use
  explicit API providers such as Gemini API, Cerebras, Groq, Perplexity, and
  OpenAI-compatible local routes.
- **Sidebar Worktrees and Quick Launch narrowed to Claude Code and Codex**.
  Gemini CLI is hidden from release shortcuts while investigation continues.
- **New terminal tabs autofocus their terminal** so split-pane session
  creation lands keyboard input in the newly opened shell.

### Fixed

- **Codex auth loop from the normal startup prompt** — the wrapper now
  launches Shelly's device-code login path before the upstream Codex TUI
  starts, avoiding the unsupported `/login` REPL route on Android.

### Known limitations

- **Gemini CLI remains Experimental**. `gemini --version` works through the
  APK bundle tier, but Gemini CLI 0.42.x has shown blank TUI startup, slow
  rendering, and shell-tool signal 11 behavior on Android/musl. Gemini API
  remains supported for AI Pane/background use.

## [5.2.0] - 2026-05-06

### Added

- **Latest Claude Code 2.1.131 runs as the default tier** — the runtime
  updater promotes the latest `@anthropic-ai/claude-code-linux-arm64-musl`
  release and the LD_PRELOAD wrappers carry the trampoline. Bash tool
  works end to end inside Claude Code at 2.1.131.
- **Sidebar Quick Launch section** between TASKS and REPOSITORIES.
  Three compact chips (Claude orange / Codex green / Gemini blue) open
  a fresh Terminal pane and run the matching CLI in one tap.
- **Bun.hash polyfill** with full named-variant coverage (wyhash,
  cityHash32/64, xxHash3/32/64, murmur32v2/v3, murmur64v1/v2, rapidhash,
  adler32, crc32). SHA-256-backed; honours the `seed` argument so
  `Bun.hash(K, Bun.hash(q))` retains its seed-distinct invariant.
- **Runtime-failure feedback loop** — native-tier crash signals append
  to `~/.shelly-runtime/.runtime-failures`; the next
  `__shelly_bg_cli_update` consumes the file and adds those versions
  to `recordFailedVersion`'s cooldown so the updater walks past them.
- **`SHELLY_LEGACY_NPM_PIN`** environment variable — defaults to
  `2.1.112` (last npm release with `cli.js`); override to test a
  different tag.
- **`SHELLY_PREFER_NATIVE_CLAUDE`** environment variable — historically
  required to opt in to the native Bun SEA tier. No longer needed for
  default usage now that the SEA path is stable; kept for explicit
  control.
- **`BUN_TMPDIR=$HOME/.bun-tmp`** is set in the bashrc so Bun's lazy
  `.node` extraction has a known writable directory and a single-shot
  retry can clean it on crash.

### Changed

- **`exec-wrapper.c` and `exec-wrapper-musl.c` rewritten to use raw
  arm64 `svc #0` syscalls** — `dlsym(RTLD_NEXT, ...)`, libdl, liblog,
  malloc, and TLS were all removed from the LD_PRELOAD shim's
  interception path. The bug class "wrapper crashes during fresh CI
  rebuild" is gone.
- **Two embedded Bun SEA `.node` add-ons are byte-patched out** —
  `audio-capture.node` and `image-processor.node` loader call sites
  return `null` instead of invoking `process.dlopen()`. Same-length
  patch keeps offsets stable. Voice native input and the image
  processor native helper are disabled; JS fallbacks handle the
  "feature missing" case. Patch is applied both at runtime promotion
  time (`shelly-runtime-update.js`) and at CI build time (the bundled
  `libclaude.so`).
- **`__shelly_bg_cli_update` pinned to
  `@anthropic-ai/claude-code@2.1.112`** by default. 2.1.113+ removed
  `cli.js` from the npm tarball, so chasing `@latest` on a Node-only
  path is structurally impossible.
- **`LibExtractor.kt::ALWAYS_REFRESH` extended** to include
  `libexec_wrapper.so` and `claude` (the bundled byte-patched
  `libclaude.so`). Wrapper rewrites and SEA byte patches now reach
  existing devices on app upgrade without a `versionCode` bump.
- **`BASHRC_VERSION` 73 → 76**.
- **Quick Launch chip styling** — compact one-row layout, Anthropic
  copper/orange (`#CC785C`) for Claude.

### Fixed

- **Wrapper SIGSEGV on fresh CI rebuild** (`pc=0x1ff0` PLT
  trampoline). Root cause was the bionic linker not resolving the
  wrapper's `dlsym` PLT entry; raw-syscall rewrite eliminates the
  dependency entirely.
- **Bun SEA segfault while loading `audio-capture.node` /
  `image-processor.node`** (Anthropic Claude Code issue
  [#54530](https://github.com/anthropics/claude-code/issues/54530)).
  Bypassed at the SEA level via byte patch.
- **`grep` SEGV in any pipeline** — `static __thread char rewrite_buf[]`
  in the LD_PRELOAD wrapper pulled in Clang's emulated-TLS helper,
  whose own PLT entries were unresolved. Buffer is now stack-allocated
  and threaded through `rewrite_path()` as a parameter; `errno = ...`
  writes (also TLS-backed) were also removed.
- **`Bun.hash is not a function`** at Claude Code 2.1.112 startup
  through the legacy npm tier — covered by the new polyfill.

### Known limitations

- Claude Code's voice native input and image processor native paths
  are disabled. Re-enable automatically once Bun upstream fixes the
  Android arm64 musl `.node` segfault.
- `~/.shelly-cli` legacy install uses `--omit=optional`, so versions
  past 2.1.112 won't populate `cli.js` from Anthropic's restructured
  npm package. Pin defaults make this a no-op for users today.
- `ALWAYS_REFRESH += "claude"` copies ~220 MB out of the APK on every
  app launch. Future work: sha / build-marker diff refresh.

## [5.1.1] - 2026-05-01

### Added

- **Build 782 security harness** — documented the release-gate checks for
  `shelly-doctor` credential hygiene, CLI runtime smoke tests, and GitHub
  secret-scanning false-positive handling in
  `docs/superpowers/specs/2026-05-01-build-782-security-harness.md`.
- **Log secret redaction** — app debug logging now redacts common API key and
  token patterns before writing to logcat. Unit tests cover OpenAI, Google,
  Groq, Cerebras, and environment-style secret strings without keeping literal
  secret-shaped fixtures in the repository.
- **`shelly-doctor` security checks** — doctor now reports leftover credential
  handoff files in `/sdcard/Download`, private-mode status for credential files,
  and whether known API-key environment variables are present.

- **Ask Pane** — Shelly's self-documenting assistant (Stage 1). New
  pane type `ask` opens via the "+" menu or pane switcher. Users ask
  natural-language questions ("can Shelly do X?" / "how do I use Y?")
  and the built-in feature catalog + curated shipping/roadmap snippets
  feed into a Groq-backed answer via the existing streaming dispatch.
  Each response ends with a coloured status badge:

    ✅ **AVAILABLE**       — feature ships today; answer walks through it.
    ⏳ **PLANNED**          — on the DEFERRED backlog; priority surfaced
                             when stated.
    ❌ **NOT_AVAILABLE**    — no evidence in docs; Stage 2 will add a
                             one-tap "Create GitHub issue" button here.

  No new LLM plumbing: reuses `groqChatStream` via `systemPromptOverride`.
  Zero native/Kotlin changes.

- **`shelly-cs open` routes into Shelly's Browser Pane via deep link**.
  A custom `shelly://browser?url=<encoded>` scheme is registered on
  Shelly's `MainActivity` (the `shelly://` family was already in the
  manifest from expo-router scaffolding — we just added a handler in
  `app/_layout.tsx`). The codespace web URL lands inside Shelly's
  in-app WebView instead of kicking out to Chrome. Falls back to the
  raw VIEW intent (external browser) if the deep-link start fails.

- **`cs` shortcut + default codespace**. `cs` is a `.bashrc` alias for
  `shelly-cs`. `shelly-cs use <name>` persists a default codespace to
  `$HOME/.shelly-cs/config.json` (verified via REST before saving).
  `shelly-cs open` with no args resolves in order: positional arg →
  default → the only Available/Shutdown codespace → helpful error.
  `shelly-cs list` marks the default with a yellow ★. `shelly-cs`
  with no command falls through to `open` when authenticated.

  Target UX from any `$PWD`:
  ```
  cs use sturdy-cod-557j97jgggjc7p4w   # one-time
  cs                                    # → codespace in Browser Pane
  ```

- **Clipboard auto-copy during `shelly-cs auth`**. The OAuth device
  code is written to the Android clipboard via a new `shelly://
  clipboard?text=<encoded>` deep link handled by the same
  `app/_layout.tsx` Linking listener. `app/_layout.tsx` calls
  `Clipboard.setStringAsync` (already a project dep). Paste directly
  in the browser instead of retyping the 8-char pair.

- **`shelly-cs` — GitHub Codespaces CLI** (Phase 1 minimum). Pure-Node
  helper that speaks the GitHub REST API directly. No gh CLI dependency,
  no external binaries, bundled bionic `node` runs it unchanged. Ships
  as an APK asset (`modules/.../assets/shelly-cs.js`) extracted to
  `$HOME/.shelly-cs/shelly-cs.js` on every launch.

  Commands: `auth` (OAuth device flow against the Shelly OAuth App),
  `list`, `create [--repo O/R]` (defaults to
  `RYOITABASHI/shelly-codespace-template` which pre-installs
  `@anthropic-ai/claude-code`), `open`, `stop`, `delete --yes`,
  `doctor`, `logout`. `ssh` is stubbed for Phase 1.5 — `open` gives
  you the codespace's web terminal for now.

  Env-overridable constants: `SHELLY_OAUTH_CLIENT_ID`,
  `SHELLY_CS_DEFAULT_REPO`, `SHELLY_CS_SCOPE`, `SHELLY_CS_DEBUG`.

- **Three-tier fallback for `claude`**: `$HOME/.shelly-cli` (auto-updated)
  → `$HOME/.shelly-cli.prev` (last-known-good snapshot) →
  `$libDir/node_modules` (APK-bundled golden). `claude()` walks the
  tiers at invocation time, reporting which tier it landed on (unless
  `SHELLY_SILENT_CLI_TIER=1`). The `__shelly_bg_cli_update` background
  job now stages into `$HOME/.shelly-cli.staging`, runs a 15-second
  `node cli.js --version` health check, and rotates only on success —
  a broken `@latest` never reaches the live tree and never blocks the
  `claude` command.

- Four additional theme presets: **Dracula**, **Nord**, **Gruvbox**,
  **Tokyo Night**. Selectable from Settings → Display → Theme or the
  Command Palette (`theme-dracula`, `theme-nord`, `theme-gruvbox`,
  `theme-tokyo-night`). Runtime swap, no PTY restart.
- **MCP Servers** management UI wired into Settings → Integrations.
  Opens the existing `McpSection` (catalog, add/remove, run command)
  as a slide-up Modal backed by the JNI `execCommand` bridge.
- **Local LLM · llama.cpp** management UI wired into Settings →
  Integrations. Opens the existing `LlamaCppSection` (model catalog
  with RAM hints, guided setup, download, start/stop, delete) as a
  slide-up Modal with a 10-minute command timeout so builds and
  downloads don't get killed.
- **Scheduled agents** in the Sidebar Tasks section: lists every
  registered `@agent` with run-now (▶) and delete (🗑) actions backed
  by `agent-executor.generateRunNowCommand()` and
  `agent-manager.deleteAgent()`.
- `SECURITY.md` and `CHANGELOG.md`. README now carries a GitHub
  Actions build badge.

### Changed

- **`claude` dispatch simplified** to `_run node cli.js` (v26 pattern
  restored). The v28–v30 detour (Bun binary + proot + Alpine chroot +
  musl sub-package + CA bundle + `/etc/*` population) turned out to be
  over-engineering — the npm tarball for
  `@anthropic-ai/claude-code@<=2.1.112` ships a plain-JS `cli.js` that
  runs under Shelly's bundled bionic node unmodified. Five-agent survey
  (GitHub issues, Ishabdullah/claude-code-termux, Qiita/Zenn/LINUX DO)
  converged on the same dispatch.
- **`claude-code` pinned to 2.1.112** — the final release that ships
  `cli.js` as a pure-JS entry point. Both the CI bundle step and
  `__shelly_bg_cli_update` pin explicitly. 2.1.113 replaced `cli.js`
  with a Bun-compiled SEA binary (`bin/claude.exe`) whose only entry
  point `cli-wrapper.cjs` is a platform-detect + spawn launcher with no
  JS fallback. Latest claude-code on mobile now requires Codespaces —
  see `shelly-cs` above.
- **Paste pipeline (bug #97 root fix)** — multi-line paste now arrives
  at bash as a single bracketed-paste chunk again. Earlier dispatch
  failed on bionic bash's readline because the ESC in `\e[200~` was
  swallowed by the meta-prefix handler; we now trigger
  `bracketed-paste-begin` via an ESC-free `\C-x\C-b` keybind instead,
  which `.bashrc` binds in the emacs, vi-insert, and vi-command
  keymaps. `TerminalEmulator.paste()` gates the wrap on DECSET 2004 so
  vim / less / nano still get the pre-#91 `\r?\n → \r` fallback.
- **README** — Coming Soon trimmed to genuine unknowns only (app icon
  + store distribution, end-to-end device smoke tests). Status table
  rewritten to reflect shipping state of theme presets, MCP,
  llama.cpp, SSH profiles, scheduled agents, and Ports monitor.
- **Sidebar Profiles** is now documented as shipping (it had been a
  section shell in the README but was in fact a fully-wired orphan
  the whole time — ~/.ssh/config import, long-press edit/delete,
  tap-to-insert `ssh -i KEY user@host -p PORT`, key-file auth only).

### Removed

- **Sidebar CLOUD section** — the Google Drive / Dropbox / OneDrive
  placeholder rows, the OAuth URL table, and `handleCloudConnect`.
  Shelly defers cloud storage to [`rclone`](https://rclone.org), which
  already speaks 40+ backends from the terminal pane. README Feature
  Tour now points at rclone directly. Status table flips the Cloud
  row from 🟡 to 🚫 out-of-scope.

### Known issues

These are tracked for the first tagged release but not yet fixed:

- **Enter key sometimes needs two presses** in freshly-spawned PTY
  sessions. Suspected to be the `TerminalSession` Kotlin
  non-blocking read loop racing with the initial prompt render —
  native debug next.
- **Voice dialogue, immortal sessions, and AlarmManager scheduling**
  are wired end-to-end but have not been smoke-tested on-device since
  the Plan B (Termux-free) migration.
- **App icon + Play Store / F-Droid distribution** — the APK ships
  via GitHub Releases only. Icon brief exists, store flow does not.

---

Earlier history (pre-changelog) is visible in `git log`. Noteworthy
milestones:

- **Shelly theme preset + runtime swap + Silkscreen single-weight
  monkey-patch** — `4687da97` through `ca428062`
- **Plan B (Termux-free JNI forkpty + APK-bundled binaries)**
  completes — commit `1323a287`
- **Superset UI redesign** — 50+ commits, mock-faithful pane/sidebar
  layout with Silkscreen pixel font
- **AI Edit golden path** — stage → unified diff → per-hunk accept →
  disk writeback with fuzzy re-anchor

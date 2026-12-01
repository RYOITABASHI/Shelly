# Temporary file transfer with Tailcat

Implementation branch: `feat/tailcat-transfer`. Verified on device as the adb shell user; verification inside the app is pending.

## Use

1. Open Settings → Temporary file transfer (Tailcat).
2. Install the optional Tailcat tool from a release build. Installation uses the existing size/SHA-256 verifier and atomic pack installer. The APK does not contain the Tailcat executable.
3. On the receiving device, choose **Receive a file**, confirm, and privately share the displayed connection string.
4. On the sending device, choose a file, paste that string, choose **Send selected file**, and confirm.
5. Wait for **Complete — receipt verified**. The receiver checks length and SHA-256 before returning its receipt. Received files live under `~/tailcat-inbox/<session>/` with private permissions.

One regular file per session, up to 1 GiB; no directory trees. The session keeps running while Shelly is in the background, because the receiver has to switch apps to share the connection string (owner decision, 2026-12-01). Stop and closing the transfer sheet request immediate termination. A separate worker enforces the 10-minute maximum even if the UI disappears, and ends a connected transfer after 30 seconds without data in either direction: killing Tailcat on one side sends the peer nothing, so without this the peer would wait (keeping a partial file) until the lease. Android may itself suspend/kill that worker; app-process death timing needs device verification. A missing/corrupt status triggers a stop request; if that request fails, the lease is the fallback.

Connection strings grant access to that one receive session, so share them only with the sender. The first connection consumes the receiver, even when its input is invalid. Clipboard copies are explicit and are not automatically erased. Transfer credentials do not enter terminal history, app settings, or debug logs. The helper keeps request/status files in private `~/.shelly/tailcat/<session>/`; request files are removed when the worker takes them, and status credentials are removed on normal termination. An abruptly killed worker may leave stale private state; its address becomes invalid when the Tailcat process exits.

## Format and boundaries

This feature uses Tailcat's TCP forwarding and a Shelly-specific single-file framing protocol, **not `tailcat cp`**. The receiver reads exactly the declared size and then writes its receipt; the sender keeps its stdin open until that receipt arrives. Closing stdin earlier let Tailcat drop the stream before the last bytes arrived (seen on device), so the protocol never relies on a half-close. The sender sends the name chosen in the document picker, not the cache copy's random file name. That command relies on system SCP, which Shelly does not bundle. Both endpoints need this feature or the companion Node helper below.

The receiver exposes only tunnel port 43819, mapped to a randomly assigned loopback listener. It closes the listener after its first connection. This exposes no terminal, SSH, execution API, network route, or existing directory. The received name is validated, writes use a new private directory and an exclusive temporary file, and the finished file is renamed into place only if no entry of that name exists. Android's SELinux policy denies hard links in app data (EACCES on device), so the earlier `link()`-based publish could not work there. Failed/truncated/cancelled transfers remove the partial file. Actual disk use can reach 1 GiB, in addition to the sender's document-picker cache copy. Tailcat relays may impose bandwidth limits; no transfer speed is guaranteed.

## Desktop companion

Use Node.js and the official Tailcat 0.8.0 CLI on Linux/macOS. The helper is `scripts/shelly-tailcat.js`, using only Node built-ins. Set `SHELLY_TAILCAT_BINARY` to the absolute executable path, leave `SHELLY_LIB_DIR` unset, and use the same helper CLI:

- `available`: check whether the selected binary exists.
- `start '<JSON>'`: `{ "mode": "receive" }` or `{ "mode": "send", "source": "/absolute/file", "address": "tc…" }`. Returns the session ID.
- `status <id>`: read its phase, receive connection string, byte counts, and completed file path.
- `stop <id>`: cancel. Poll until stopped. The helper's 10-minute lease applies here too.

Protect these outputs: status may contain the receive credential. This companion does not install Tailcat or modify DNS/routing. Windows companion execution is not verified.

## Running the official Android binary

Android forbids executing files from app data, so Shelly runs everything through `/system/bin/linker64`. For the official Go binary that inserts the binary's own path as `os.Args[1]`, and Tailcat then rejects its arguments. Tailcat 0.8.0 removes that extra argument only when `TERMUX_VERSION` is set and `argv[0]` names the binary (`cmd/tailcat/argvfix_termux.go`). The helper's `launchTailcat()` and the bashrc `__shelly_tailcat_run` (used by the `tailcat` wrapper and the command-not-found handler) set both. Without this the receive side fails with `launch-failed` and the CLI prints its usage.

The settings sheet's commands run through `execCommand`, whose environment has no `SHELLY_LIB_DIR`; the client passes `SHELLY_LIB_DIR="$LD_LIBRARY_PATH"` and starts node through linker64.

## Distribution and validation

`third-party/tailcat/android-arm64.json` pins the official Android archive URL and SHA-256. CI verifies that archive, packages the binary and BSD license in a deterministic optional pack, and pins the pack's hash/size into release JS using the existing pipeline. The license also lives in `third-party/tailcat/LICENSE`.

Non-publishing/PR builds retain empty optional-pack pins and intentionally refuse installation. No fallback downloads unverified code. A release build on main must publish/pin the new pack before users can install it through Settings. Do not mark the feature shipped until Android QA passes.

Validation commands:

- `pnpm check`
- `pnpm test --selectProjects unit --runInBand --runTestsByPath __tests__/tailcat-transfer.test.ts __tests__/optional-packs.test.ts __tests__/optional-packs-bashrc-sync.test.ts __tests__/optional-pack-installer.test.ts`
- `node scripts/eval/tailcat-smoke.cjs` tests the actual worker processes using a local TCP stand-in; it is not an encryption test.
- `node scripts/eval/tailcat-smoke.cjs /absolute/path/to/official/tailcat` tests the official CLI using real relay discovery, encryption, and the same worker. Requires network access to Tailcat's relays. It never prints connection credentials. The stand-in mode needs a POSIX system (the fake binary is a shebang script).
- On Android, run it with node through linker64 and `SHELLY_SMOKE_NODE=<node binary>`, `SHELLY_SMOKE_LIB_DIR=<dir with packs/tailcat/tailcat>`, `TMPDIR=<writable dir>`; `SHELLY_SMOKE_BYTES` sets the payload size. The helper then launches Tailcat exactly as the app does.

Device QA: install a release APK, install the pack, transfer a binary and an empty file between two devices, compare hashes, verify Japanese/quoted filenames, stop while waiting and mid-transfer, interrupt connectivity, background/close/reopen the sheet, force-stop/relaunch the app, and confirm expiry at 10 minutes. Repeat with Tailscale connected. Verify failed transfers leave no partial file, only the new inbox is writable, and all pre-existing files/settings remain intact.

## Recorded checks (2026-12-01)

- TypeScript: `tsc --noEmit` passed.
- Six focused unit suites: 110 tests passed, including malformed/truncated input, digest mismatch, overwrite protection, shell quoting, close-during-start, optional-pack verification, and existing helper compatibility.
- Process-level local transport test: 1 MiB binary send/receive with digest receipt, permissions and credential cleanup passed; waiting cancellation passed. This uses a TCP stand-in, not real WireGuard.
- Official Linux Tailcat 0.8.0 archive hash/version verified. The real transport smoke did not complete in this environment; encrypted end-to-end behavior remains unverified. Do not infer a network cause from that result alone.
- Android arm64 archive SHA-256 verified; inspected as an AArch64 PIE executable using `/system/bin/linker64`.
- Android release build and device QA were not run in this workspace.

## Recorded checks on Galaxy Z Fold6 (2026-12-01, adb shell user)

Run from `/data/local/tmp` as the adb shell user, with node and its libraries taken from the installed Shelly APK and the official `tailcat_0.8.0_android_arm64.tar.gz` (SHA-256 verified). Both endpoints ran on the same phone through Tailscale's public DERP relay (region Tokyo): a real encrypted Tailcat transport, but not a two-device test and not the app's own SELinux domain.

- Found and fixed: Tailcat started through linker64 misread its arguments (`launch-failed`); the hard-link publish failed with EACCES; the last bytes could be lost when the sender closed stdin; a stalled peer was never noticed (partial file kept until the lease); later Tailcat stderr could move a live transfer back to `waiting` and re-expose the address; the picker's cache name replaced the original file name; the settings sheet could not find the pack (no `SHELLY_LIB_DIR` in `execCommand`).
- After the fixes: the smoke test passed with 1 MiB (three runs), 50 MiB and 100 MiB (about 6.4 s) payloads, an empty file, and cancellation while waiting.
- Stopping either side mid-transfer: the other side reported `transfer-failed` within about 30 s and the inbox was empty.
- The settings sheet's exact command string, run by the bundled bash with only `LD_LIBRARY_PATH` set: `available`, receive, and send with a cache-copy source and the name `写真 'x'.jpg`, saved under that name with mode 0600 and identical content.
- The bashrc `__shelly_tailcat_run` printed `v0.8.0` through linker64 without leaking `TERMUX_VERSION`.
- Not covered: the app's own process (untrusted_app SELinux domain), two devices, the settings UI, pack installation, Tailscale VPN coexistence, app-process death.

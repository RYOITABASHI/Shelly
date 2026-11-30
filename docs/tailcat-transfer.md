# Temporary file transfer with Tailcat

Implementation branch: `feat/tailcat-transfer`. Android verification is pending.

## Use

1. Open Settings → Temporary file transfer (Tailcat).
2. Install the optional Tailcat tool from a release build. Installation uses the existing size/SHA-256 verifier and atomic pack installer. The APK does not contain the Tailcat executable.
3. On the receiving device, choose **Receive a file**, confirm, and privately share the displayed connection string.
4. On the sending device, choose a file, paste that string, choose **Send selected file**, and confirm.
5. Wait for **Complete — receipt verified**. The receiver checks length and SHA-256 before returning its receipt. Received files live under `~/tailcat-inbox/<session>/` with private permissions.

One regular file per session, up to 1 GiB; no directory trees. Use the app in the foreground. Stop, closing the transfer sheet, or backgrounding Shelly requests immediate termination. A separate worker enforces the 10-minute maximum even if the UI disappears. Android may itself suspend/kill that worker; app-process death timing needs device verification. A missing/corrupt status triggers a stop request; if that request fails, the lease is the fallback.

Connection strings grant access to that one receive session, so share them only with the sender. The first connection consumes the receiver, even when its input is invalid. Clipboard copies are explicit and are not automatically erased. Transfer credentials do not enter terminal history, app settings, or debug logs. The helper keeps request/status files in private `~/.shelly/tailcat/<session>/`; request files are removed when the worker takes them, and status credentials are removed on normal termination. An abruptly killed worker may leave stale private state; its address becomes invalid when the Tailcat process exits.

## Format and boundaries

This feature uses Tailcat's TCP forwarding and a Shelly-specific single-file framing protocol, **not `tailcat cp`**. That command relies on system SCP, which Shelly does not bundle. Both endpoints need this feature or the companion Node helper below.

The receiver exposes only tunnel port 43819, mapped to a randomly assigned loopback listener. It closes the listener after its first connection. This exposes no terminal, SSH, execution API, network route, or existing directory. The received name is validated, writes use a new private directory and an exclusive temporary file, and an exclusive link prevents overwriting any existing destination. Failed/truncated/cancelled transfers remove the partial file. Actual disk use can reach 1 GiB, in addition to the sender's document-picker cache copy. Tailcat relays may impose bandwidth limits; no transfer speed is guaranteed.

## Desktop companion

Use Node.js and the official Tailcat 0.8.0 CLI on Linux/macOS. The helper is `scripts/shelly-tailcat.js`, using only Node built-ins. Set `SHELLY_TAILCAT_BINARY` to the absolute executable path, leave `SHELLY_LIB_DIR` unset, and use the same helper CLI:

- `available`: check whether the selected binary exists.
- `start '<JSON>'`: `{ "mode": "receive" }` or `{ "mode": "send", "source": "/absolute/file", "address": "tc…" }`. Returns the session ID.
- `status <id>`: read its phase, receive connection string, byte counts, and completed file path.
- `stop <id>`: cancel. Poll until stopped. The helper's 10-minute lease applies here too.

Protect these outputs: status may contain the receive credential. This companion does not install Tailcat or modify DNS/routing. Windows companion execution is not verified.

## Distribution and validation

`third-party/tailcat/android-arm64.json` pins the official Android archive URL and SHA-256. CI verifies that archive, packages the binary and BSD license in a deterministic optional pack, and pins the pack's hash/size into release JS using the existing pipeline. The license also lives in `third-party/tailcat/LICENSE`.

Non-publishing/PR builds retain empty optional-pack pins and intentionally refuse installation. No fallback downloads unverified code. A release build on main must publish/pin the new pack before users can install it through Settings. Do not mark the feature shipped until Android QA passes.

Validation commands:

- `pnpm check`
- `pnpm test --selectProjects unit --runInBand --runTestsByPath __tests__/tailcat-transfer.test.ts __tests__/optional-packs.test.ts __tests__/optional-packs-bashrc-sync.test.ts __tests__/optional-pack-installer.test.ts`
- `node scripts/eval/tailcat-smoke.cjs` tests the actual worker processes using a local TCP stand-in; it is not an encryption test.
- `node scripts/eval/tailcat-smoke.cjs /absolute/path/to/official/tailcat` tests the official CLI on Linux using real relay discovery, encryption, and the same worker. Requires network access to Tailcat's relays. It never prints connection credentials.

Device QA: install a release APK, install the pack, transfer a binary and an empty file between two devices, compare hashes, verify Japanese/quoted filenames, stop while waiting and mid-transfer, interrupt connectivity, background/close/reopen the sheet, force-stop/relaunch the app, and confirm expiry at 10 minutes. Repeat with Tailscale connected. Verify failed transfers leave no partial file, only the new inbox is writable, and all pre-existing files/settings remain intact.

## Recorded checks (2026-12-01)

- TypeScript: `tsc --noEmit` passed.
- Six focused unit suites: 110 tests passed, including malformed/truncated input, digest mismatch, overwrite protection, shell quoting, close-during-start, optional-pack verification, and existing helper compatibility.
- Process-level local transport test: 1 MiB binary send/receive with digest receipt, permissions and credential cleanup passed; waiting cancellation passed. This uses a TCP stand-in, not real WireGuard.
- Official Linux Tailcat 0.8.0 archive hash/version verified. The real transport smoke did not complete in this environment; encrypted end-to-end behavior remains unverified. Do not infer a network cause from that result alone.
- Android arm64 archive SHA-256 verified; inspected as an AArch64 PIE executable using `/system/bin/linker64`.
- Android release build and device QA were not run in this workspace.

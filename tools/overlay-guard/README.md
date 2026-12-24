# overlay-guard

Writing `Settings.Global overlay_display_devices` over adb puts an overlay
display on the phone's own screen (display 0). Android has no per-key write ACL
for the shell uid, so this development tool reverts the value on the device.

## `sentinel/` (built by `.github/workflows/build-overlay-sentinel.yml`)

`OverlaySentinel` runs as the shell uid via `app_process` from
`/data/local/tmp/overlay-sentinel.dex`, log `/data/local/tmp/overlay-sentinel.log`.
Android 17 refuses content observers from an app_process ("Failed to find
PID"), so it polls once a second through an in-process `shellCommand` on the
`settings` binder (no fork; ~0.2% of a core measured) and deletes any value
other than null / "" / none (revert 5–6 ms after detection on device).
Shelly never gets WRITE_SECURE_SETTINGS (its agent workers share its uid).

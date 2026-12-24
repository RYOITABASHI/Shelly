/**
 * Whether a local model file is on this device. lib/local-llm-autostart.ts
 * refreshes it; lib/agent-tool-router.ts (pure, synchronous) reads it.
 * `null` = not checked yet, which counts as installed: on-device is the default.
 */
let installed: boolean | null = null;

export function setLocalModelInstalled(value: boolean | null): void {
  installed = value;
}

export function localModelKnownMissing(): boolean {
  return installed === false;
}

import { readFileSync } from "node:fs";
import { join } from "node:path";

const nativeSources = join(
  __dirname,
  "../modules/terminal-view/android/src/main/java",
);
const terminal = readFileSync(
  join(nativeSources, "com/termux/view/TerminalView.java"),
  "utf8",
);
const client = readFileSync(
  join(nativeSources, "expo/modules/terminalview/ShellyTerminalView.kt"),
  "utf8",
);

describe("native terminal IME source contracts", () => {
  it("keeps the IME composing path so conversion candidates stay available", () => {
    // Char-based enforcement makes TerminalView advertise a
    // visible-password input type, and Gboard then suppresses the
    // conversion candidate strip (verified on device, build 3361).
    expect(client).toContain("shouldEnforceCharBasedInput(): Boolean = false");
  });

  it("advertises a composing text input type, not a password variation", () => {
    expect(terminal).toMatch(
      /\} else \{\s*\/\/ TYPE_CLASS_TEXT enables IME composing[\s\S]*?outAttrs\.inputType = InputType\.TYPE_CLASS_TEXT \| InputType\.TYPE_TEXT_FLAG_NO_SUGGESTIONS;/,
    );
  });

  it("finishes pending composition before writing an IME Enter key", () => {
    expect(terminal).toMatch(
      /kc == KeyEvent\.KEYCODE_ENTER \|\| kc == KeyEvent\.KEYCODE_NUMPAD_ENTER\)\) \{\s*finishComposingText\(\);\s*sendToPtyAndShadow\("\\r"\);/,
    );
  });

  it("finishes pending composition before submitting a standalone text newline", () => {
    expect(terminal).toMatch(
      /if \("\\n"\.equals\(commitStr\) \|\| "\\r"\.equals\(commitStr\)\) \{\s*finishComposingText\(\);/,
    );
  });
});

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
  it("requests character-based input with a valid text input type", () => {
    expect(client).toContain("shouldEnforceCharBasedInput(): Boolean = true");
    expect(terminal).toMatch(
      /if \(mClient\.shouldEnforceCharBasedInput\(\)\) \{\s*outAttrs\.inputType = InputType\.TYPE_CLASS_TEXT\s*\| InputType\.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD\s*\| InputType\.TYPE_TEXT_FLAG_NO_SUGGESTIONS;/,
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

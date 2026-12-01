import { readFileSync } from 'fs';
import { join } from 'path';

const source = join(__dirname, '../modules/terminal-emulator/android/src');
const read = (file: string) => readFileSync(join(source, file), 'utf8');
const kotlin = 'java/expo/modules/terminalemulator';

it('keeps both production callers on the package-launch default', () => {
  const foreground = read(`main/${kotlin}/McpApprovalForeground.kt`);
  expect(foreground).toContain('destination: Destination = Destination.Shelly');
  expect(foreground).toContain('app.packageManager.getLaunchIntentForPackage(app.packageName)');
  expect(read(`main/${kotlin}/McpTypedOpConsumer.kt`))
    .toMatch(/McpApprovalForeground\.show\(\s*app, waitUntilMs,\s*canPresent/);
  expect(read(`main/${kotlin}/LauncherApprovalNotifier.kt`))
    .toContain('McpApprovalForeground.show(app, deadline, canPresent');
});

it('registers the protected probe only in the debug manifest', () => {
  expect(read('main/AndroidManifest.xml')).not.toContain('McpPresentationProbe');
  const debugManifest = read('debug/AndroidManifest.xml');
  expect(debugManifest).toMatch(/<receiver[^>]+McpPresentationProbeReceiver[^>]+android:permission="android.permission.DUMP"/);
  expect(debugManifest).toMatch(/<activity[^>]+McpPresentationProbeActivity[^>]+android:exported="false"/);
  expect(read(`debug/${kotlin}/McpPresentationProbe.kt`))
    .toContain('McpApprovalForeground.show(app, System.currentTimeMillis() + remainingMs(), destination)');
});

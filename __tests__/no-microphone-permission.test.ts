/** Shelly never records audio, but expo-audio (sound effects) declares the microphone. */
import * as fs from 'fs';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { removeAudioRecordingService } = require('../plugins/with-android-security.js');

const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const SERVICE = 'expo.modules.audio.service.AudioRecordingService';

it('the plugin removes the recording service once and keeps the others', () => {
  const manifest = { manifest: { $: {}, application: [{ $: {}, service: [{ $: { 'android:name': 'keep' } }] }] } };
  removeAudioRecordingService(manifest);
  removeAudioRecordingService(manifest);
  expect(manifest.manifest.application[0].service).toEqual([
    { $: { 'android:name': 'keep' } },
    { $: { 'android:name': SERVICE, 'tools:node': 'remove' } },
  ]);
  expect(manifest.manifest.$).toHaveProperty('xmlns:tools');
});

it('app.config and the tracked manifest both block the audio permissions', () => {
  const blocked = /blockedPermissions: \[([^\]]*)\]/.exec(read('app.config.ts'))![1];
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  for (const name of ['RECORD_AUDIO', 'MODIFY_AUDIO_SETTINGS']) {
    expect(blocked).toContain(`"android.permission.${name}"`);
    expect(manifest).toContain(`<uses-permission android:name="android.permission.${name}" tools:node="remove"/>`);
  }
});

it('`shelly device tts` can still see the text-to-speech engine', () => {
  expect(read('modules/terminal-emulator/android/src/main/AndroidManifest.xml'))
    .toContain('android.intent.action.TTS_SERVICE');
});

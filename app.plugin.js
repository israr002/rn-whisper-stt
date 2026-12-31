// Expo config plugin: `"plugins": ["tinyasr.rn"]` in app.json.
//
// iOS: sets the microphone permission text and, unless backgroundAudio is false, the "audio"
// background mode so transcription continues in the background or with the screen locked.
// Android: the library's manifest already adds the permissions and the recording service, so there
// is nothing to do unless backgroundAudio is false. Then the service and its microphone permission
// (the one Google Play asks apps to declare) are taken out of the app.
//
// Options: { microphonePermission?: string, backgroundAudio?: boolean }
const DEFAULT_MIC_TEXT = 'Used to transcribe speech on your device.';

const MIC_SERVICE_PERMISSION =
  'android.permission.FOREGROUND_SERVICE_MICROPHONE';
const RECORDING_SERVICE = 'com.tinyasrrn.recorder.RecordingService';

function withoutRecordingService(config) {
  // Only here: expo is an optional peer dependency
  const { withAndroidManifest } = require('expo/config-plugins');
  // An app that asks for the permission itself has its own use for it
  const appNeedsPermission = config.android?.permissions?.includes(
    MIC_SERVICE_PERMISSION
  );
  return withAndroidManifest(config, (mod) => {
    const { manifest } = mod.modResults;
    manifest.$['xmlns:tools'] ??= 'http://schemas.android.com/tools';
    // tools:node="remove" drops what the library's manifest would add. The other permissions stay:
    // removing them would take them from every other library in the app too.
    const remove = (list, name) => {
      if (list.some((item) => item.$['android:name'] === name)) return;
      list.push({ $: { 'android:name': name, 'tools:node': 'remove' } });
    };
    if (!appNeedsPermission)
      remove((manifest['uses-permission'] ??= []), MIC_SERVICE_PERMISSION);
    remove((manifest.application[0].service ??= []), RECORDING_SERVICE);
    return mod;
  });
}

module.exports = function withTinyAsrRn(config, options = {}) {
  const { microphonePermission, backgroundAudio = true } = options;
  config.ios = config.ios ?? {};
  const plist = (config.ios.infoPlist = config.ios.infoPlist ?? {});

  // An explicit option wins; otherwise keep text the app already set.
  if (microphonePermission)
    plist.NSMicrophoneUsageDescription = microphonePermission;
  else if (!plist.NSMicrophoneUsageDescription)
    plist.NSMicrophoneUsageDescription = DEFAULT_MIC_TEXT;

  if (backgroundAudio) {
    const modes = Array.isArray(plist.UIBackgroundModes)
      ? plist.UIBackgroundModes
      : [];
    if (!modes.includes('audio')) modes.push('audio');
    plist.UIBackgroundModes = modes;
    return config;
  }
  return withoutRecordingService(config);
};

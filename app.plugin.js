// Expo config plugin: `"plugins": ["react-native-whisper-stt"]` in app.json.
//
// iOS: sets the microphone permission text and, unless backgroundAudio is false, the "audio"
// background mode so transcription continues in the background or with the screen locked.
// Android needs nothing here: the library's manifest already adds the microphone, foreground
// service, wake lock and notification permissions and the recording service.
//
// Options: { microphonePermission?: string, backgroundAudio?: boolean }
const DEFAULT_MIC_TEXT = 'Used to transcribe speech on your device.';

module.exports = function withWhisperStt(config, options = {}) {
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
  }
  return config;
};

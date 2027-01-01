// expo is an optional peer dependency and isn't installed here, so withAndroidManifest is replaced
// by a stand-in that runs the mod on a manifest straight away.
const mockWithAndroidManifest = jest.fn((config, action) => {
  const mod = action({ ...config, modResults: config.testManifest });
  return { ...config, testManifest: mod.modResults };
});

jest.mock(
  'expo/config-plugins',
  () => ({ withAndroidManifest: mockWithAndroidManifest }),
  { virtual: true }
);

const withTinyAsrRn = require('../../app.plugin');

const MIC_SERVICE_PERMISSION =
  'android.permission.FOREGROUND_SERVICE_MICROPHONE';
const RECORDING_SERVICE = 'com.tinyasrrn.recorder.RecordingService';

function emptyManifest() {
  return {
    manifest: {
      $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
      application: [{ $: { 'android:name': '.MainApplication' } }],
    },
  };
}

function appConfig(extra = {}) {
  return { name: 'app', slug: 'app', testManifest: emptyManifest(), ...extra };
}

function removals(list = []) {
  return list
    .filter((item) => item.$['tools:node'] === 'remove')
    .map((item) => item.$['android:name']);
}

beforeEach(() => {
  mockWithAndroidManifest.mockClear();
});

describe('default options', () => {
  test('sets the microphone text and the audio background mode', () => {
    const config = withTinyAsrRn(appConfig());

    expect(config.ios.infoPlist).toEqual({
      NSMicrophoneUsageDescription: 'Used to transcribe speech on your device.',
      UIBackgroundModes: ['audio'],
    });
  });

  test('leaves the Android manifest alone', () => {
    const config = withTinyAsrRn(appConfig());

    expect(mockWithAndroidManifest).not.toHaveBeenCalled();
    expect(config.testManifest).toEqual(emptyManifest());
  });

  test('keeps the other background modes and adds audio once', () => {
    const config = withTinyAsrRn(
      appConfig({ ios: { infoPlist: { UIBackgroundModes: ['fetch'] } } })
    );
    expect(config.ios.infoPlist.UIBackgroundModes).toEqual(['fetch', 'audio']);

    const again = withTinyAsrRn(config);
    expect(again.ios.infoPlist.UIBackgroundModes).toEqual(['fetch', 'audio']);
  });

  test('replaces a UIBackgroundModes value that is not a list', () => {
    const config = withTinyAsrRn(
      appConfig({ ios: { infoPlist: { UIBackgroundModes: 'audio' } } })
    );
    expect(config.ios.infoPlist.UIBackgroundModes).toEqual(['audio']);
  });

  test('keeps the rest of the iOS config', () => {
    const config = withTinyAsrRn(
      appConfig({
        ios: { bundleIdentifier: 'com.example', infoPlist: { Other: 1 } },
      })
    );
    expect(config.ios.bundleIdentifier).toBe('com.example');
    expect(config.ios.infoPlist.Other).toBe(1);
  });
});

describe('microphonePermission', () => {
  test('sets the text', () => {
    const config = withTinyAsrRn(appConfig(), {
      microphonePermission: 'For dictation.',
    });
    expect(config.ios.infoPlist.NSMicrophoneUsageDescription).toBe(
      'For dictation.'
    );
  });

  test('wins over text the app already set', () => {
    const config = withTinyAsrRn(
      appConfig({
        ios: { infoPlist: { NSMicrophoneUsageDescription: 'From app.json' } },
      }),
      { microphonePermission: 'For dictation.' }
    );
    expect(config.ios.infoPlist.NSMicrophoneUsageDescription).toBe(
      'For dictation.'
    );
  });

  test('without it, text the app already set is kept', () => {
    const config = withTinyAsrRn(
      appConfig({
        ios: { infoPlist: { NSMicrophoneUsageDescription: 'From app.json' } },
      })
    );
    expect(config.ios.infoPlist.NSMicrophoneUsageDescription).toBe(
      'From app.json'
    );
  });
});

describe('backgroundAudio: false', () => {
  test('does not add the iOS audio background mode', () => {
    const config = withTinyAsrRn(appConfig(), { backgroundAudio: false });

    expect(config.ios.infoPlist).toEqual({
      NSMicrophoneUsageDescription: 'Used to transcribe speech on your device.',
    });
  });

  test("keeps an audio background mode the app's own config has", () => {
    const config = withTinyAsrRn(
      appConfig({ ios: { infoPlist: { UIBackgroundModes: ['audio'] } } }),
      { backgroundAudio: false }
    );
    expect(config.ios.infoPlist.UIBackgroundModes).toEqual(['audio']);
  });

  test('removes the recording service and its permission from the manifest', () => {
    const { manifest } = withTinyAsrRn(appConfig(), {
      backgroundAudio: false,
    }).testManifest;

    expect(manifest.$['xmlns:tools']).toBe('http://schemas.android.com/tools');
    expect(manifest['uses-permission']).toEqual([
      { $: { 'android:name': MIC_SERVICE_PERMISSION, 'tools:node': 'remove' } },
    ]);
    expect(manifest.application[0].service).toEqual([
      { $: { 'android:name': RECORDING_SERVICE, 'tools:node': 'remove' } },
    ]);
  });

  test('keeps the permission when the app lists it under android.permissions', () => {
    const { manifest } = withTinyAsrRn(
      appConfig({ android: { permissions: [MIC_SERVICE_PERMISSION] } }),
      { backgroundAudio: false }
    ).testManifest;

    expect(removals(manifest['uses-permission'])).toEqual([]);
    expect(removals(manifest.application[0].service)).toEqual([
      RECORDING_SERVICE,
    ]);
  });

  test('keeps the other permissions and services', () => {
    const testManifest = emptyManifest();
    testManifest.manifest['uses-permission'] = [
      { $: { 'android:name': 'android.permission.RECORD_AUDIO' } },
    ];
    testManifest.manifest.application[0].service = [
      { $: { 'android:name': 'com.example.OtherService' } },
    ];

    const { manifest } = withTinyAsrRn(appConfig({ testManifest }), {
      backgroundAudio: false,
    }).testManifest;

    expect(
      manifest['uses-permission'].map((item) => item.$['android:name'])
    ).toEqual(['android.permission.RECORD_AUDIO', MIC_SERVICE_PERMISSION]);
    expect(
      manifest.application[0].service.map((item) => item.$['android:name'])
    ).toEqual(['com.example.OtherService', RECORDING_SERVICE]);
    expect(removals(manifest['uses-permission'])).toEqual([
      MIC_SERVICE_PERMISSION,
    ]);
  });

  test('keeps an xmlns:tools the manifest already has', () => {
    const testManifest = emptyManifest();
    testManifest.manifest.$['xmlns:tools'] = 'already-set';

    const { manifest } = withTinyAsrRn(appConfig({ testManifest }), {
      backgroundAudio: false,
    }).testManifest;
    expect(manifest.$['xmlns:tools']).toBe('already-set');
  });

  test('applying it twice adds each removal once', () => {
    const once = withTinyAsrRn(appConfig(), { backgroundAudio: false });
    const { manifest } = withTinyAsrRn(once, {
      backgroundAudio: false,
    }).testManifest;

    expect(manifest['uses-permission']).toHaveLength(1);
    expect(manifest.application[0].service).toHaveLength(1);
  });
});

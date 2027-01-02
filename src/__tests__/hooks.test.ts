import { describe, expect, jest, test } from '@jest/globals';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function mockNativeModule() {
  return {
    downloadModel: jest.fn<() => Promise<string>>().mockResolvedValue('/m'),
    getModelPath: jest
      .fn<() => Promise<string | null>>()
      .mockResolvedValue('/models/model.tzf'),
    loadModel: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    isInitialized: jest.fn().mockReturnValue(true),
    startRecording: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    stopRecording: jest
      .fn<() => Promise<string>>()
      .mockResolvedValue('Hello there. Second one.'),
    isRecording: jest.fn().mockReturnValue(false),
    requestMicrophonePermission: jest
      .fn<() => Promise<boolean>>()
      .mockResolvedValue(true),
    addListener: jest.fn(),
    removeListeners: jest.fn(),
  };
}

// Fresh copies of the library, React and its renderer, which must come from one module registry
async function setup<T>(
  use: (lib: typeof import('../index')) => T,
  prepare?: (native: ReturnType<typeof mockNativeModule>) => void
) {
  jest.resetModules();
  const native = mockNativeModule();
  prepare?.(native);
  jest.doMock('../NativeTinyAsrRn', () => ({
    __esModule: true,
    default: native,
  }));
  const lib = await import('../index');
  const React = await import('react');
  const renderer = await import('react-test-renderer');
  const { DeviceEventEmitter } = await import('react-native');
  const result = { current: undefined as T };
  function Probe() {
    result.current = use(lib);
    return null;
  }
  let root: ReturnType<typeof renderer.create>;
  await renderer.act(async () => {
    root = renderer.create(React.createElement(Probe));
  });
  return {
    result,
    native,
    act: renderer.act,
    emit: (event: string, payload: unknown) =>
      renderer.act(async () => {
        DeviceEventEmitter.emit(event, payload);
      }),
    unmount: () => renderer.act(async () => root.unmount()),
  };
}

const transcript = (id: number, text: string, isFinal: boolean) => ({
  id,
  text,
  isFinal,
  audioMs: 900,
  latencyMs: 40,
  language: 'en',
  words: [],
});

describe('useTranscription', () => {
  test('collects partials and finals of its own recording', async () => {
    const t = await setup((lib) => lib.useTranscription());
    expect(t.result.current.isRecording).toBe(false);

    // Not recording yet: someone else's events are ignored
    await t.emit('TinyAsrRnTranscript', transcript(1, 'Not mine', true));
    expect(t.result.current.text).toBe('');

    await t.act(async () => {
      await t.result.current.start({ language: 'en' });
    });
    expect(t.native.requestMicrophonePermission).toHaveBeenCalled();
    expect(t.native.startRecording).toHaveBeenCalledWith(
      expect.objectContaining({ language: 'en' })
    );
    expect(t.result.current.isRecording).toBe(true);

    await t.emit('TinyAsrRnTranscript', transcript(1, 'Hello', false));
    expect(t.result.current.partial).toBe('Hello');
    await t.emit('TinyAsrRnTranscript', transcript(1, 'Hello there.', true));
    expect(t.result.current.partial).toBe('');
    expect(t.result.current.text).toBe('Hello there.');

    // A partial taken back by an empty final leaves no text
    await t.emit('TinyAsrRnTranscript', transcript(2, 'uh', false));
    await t.emit('TinyAsrRnTranscript', transcript(2, '', true));
    await t.emit('TinyAsrRnTranscript', transcript(3, 'Second one.', true));
    expect(t.result.current.text).toBe('Hello there. Second one.');
    expect(t.result.current.finals).toHaveLength(2);

    let whole = '';
    await t.act(async () => {
      whole = await t.result.current.stop();
    });
    expect(whole).toBe('Hello there. Second one.');
    expect(t.result.current.isRecording).toBe(false);
    // The text stays after stopping, until the next start or reset()
    expect(t.result.current.text).toBe('Hello there. Second one.');
    await t.act(async () => t.result.current.reset());
    expect(t.result.current.text).toBe('');
  });

  test('passes its options, which start() can override', async () => {
    const t = await setup((lib) =>
      lib.useTranscription({ endSilenceMs: 500, livePartials: false })
    );
    await t.act(async () => {
      await t.result.current.start({ endSilenceMs: 900 });
    });
    expect(t.native.startRecording).toHaveBeenCalledWith(
      expect.objectContaining({ endSilenceMs: 900, livePartials: false })
    );
  });

  test('reports a refused microphone as E_PERMISSION and does not start', async () => {
    const t = await setup((lib) => lib.useTranscription());
    t.native.requestMicrophonePermission.mockResolvedValue(false);
    await t.act(async () => {
      await expect(t.result.current.start()).rejects.toMatchObject({
        code: 'E_PERMISSION',
      });
    });
    expect(t.native.startRecording).not.toHaveBeenCalled();
    expect(t.result.current.isRecording).toBe(false);
    expect(t.result.current.error).toMatchObject({ code: 'E_PERMISSION' });
  });

  test('follows interruptions and errors', async () => {
    const t = await setup((lib) => lib.useTranscription());
    await t.act(async () => {
      await t.result.current.start();
    });
    await t.emit('TinyAsrRnRecordingState', { state: 'interrupted' });
    expect(t.result.current.interrupted).toBe(true);
    await t.emit('TinyAsrRnRecordingState', { state: 'resumed' });
    expect(t.result.current.interrupted).toBe(false);
    await t.emit('TinyAsrRnError', { code: 'E_RECORDING', message: 'Lost' });
    expect(t.result.current.error).toMatchObject({
      code: 'E_RECORDING',
      message: 'Lost',
    });
  });

  test('stops its recording when the component goes away', async () => {
    const t = await setup((lib) => lib.useTranscription());
    await t.act(async () => {
      await t.result.current.start();
    });
    await t.unmount();
    expect(t.native.stopRecording).toHaveBeenCalledTimes(1);
  });

  test('leaves a recording alone that it did not start', async () => {
    const t = await setup((lib) => lib.useTranscription());
    await t.unmount();
    expect(t.native.stopRecording).not.toHaveBeenCalled();
  });
});

describe('useModel', () => {
  test('loads a model that is already on the device', async () => {
    const t = await setup((lib) => lib.useModel({ language: 'hi' }));
    await t.act(async () => {});
    expect(t.native.downloadModel).not.toHaveBeenCalled();
    expect(t.native.loadModel).toHaveBeenCalledWith('/models/model.tzf');
    expect(t.result.current).toEqual({ ready: true, progress: 1 });
  });

  test('downloads it first when it is not, with progress', async () => {
    let finish: (path: string) => void = () => {};
    const t = await setup(
      (lib) => lib.useModel('fr-de'),
      (native) => {
        native.getModelPath
          .mockResolvedValueOnce(null)
          .mockResolvedValue('/models/fr-de.tzf');
        native.downloadModel.mockReturnValue(
          new Promise<string>((resolve) => (finish = resolve))
        );
      }
    );
    await t.act(async () => {});
    expect(t.native.downloadModel).toHaveBeenCalledTimes(1);
    expect(t.result.current).toEqual({ ready: false, progress: 0 });

    await t.emit('TinyAsrRnDownloadProgress', {
      fileName: 'tinyasr-fr-de.tzf',
      bytesWritten: 16,
      totalBytes: 32,
      progress: 0.5,
    });
    expect(t.result.current).toEqual({ ready: false, progress: 0.5 });

    await t.act(async () => finish('/models/fr-de.tzf'));
    expect(t.native.loadModel).toHaveBeenCalledWith('/models/fr-de.tzf');
    expect(t.result.current).toEqual({ ready: true, progress: 1 });
  });

  test('reports why a model could not be loaded', async () => {
    const t = await setup((lib) => lib.useModel({ language: 'xx' }));
    await t.act(async () => {});
    expect(t.result.current.ready).toBe(false);
    expect(t.result.current.error).toMatchObject({ code: 'E_MODEL' });
  });
});

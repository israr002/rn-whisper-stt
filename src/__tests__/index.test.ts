import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { Spec } from '../NativeTinyAsrRn';

type Native = jest.Mocked<Spec>;

function mockNativeModule(): Native {
  return {
    downloadModel: jest.fn<Spec['downloadModel']>(),
    getModelPath: jest.fn<Spec['getModelPath']>().mockResolvedValue(null),
    deleteModel: jest.fn<Spec['deleteModel']>().mockResolvedValue(undefined),
    cancelDownload: jest.fn<Spec['cancelDownload']>().mockResolvedValue(true),
    loadModel: jest.fn<Spec['loadModel']>().mockResolvedValue(undefined),
    isInitialized: jest.fn<Spec['isInitialized']>().mockReturnValue(false),
    releaseModel: jest.fn<Spec['releaseModel']>().mockResolvedValue(undefined),
    startRecording: jest
      .fn<Spec['startRecording']>()
      .mockResolvedValue(undefined),
    stopRecording: jest.fn<Spec['stopRecording']>().mockResolvedValue(''),
    transcribeFile: jest.fn<Spec['transcribeFile']>().mockResolvedValue({
      text: 'hello there',
      segments: [
        {
          text: 'hello there',
          startMs: 0,
          endMs: 900,
          words: [
            { text: 'hello', startMs: 0, endMs: 400 },
            { text: 'there', startMs: 450, endMs: 900 },
          ],
        },
      ],
      language: 'en',
      audioMs: 1000,
      elapsedMs: 50,
    }),
    cancelTranscribeFile: jest
      .fn<Spec['cancelTranscribeFile']>()
      .mockResolvedValue(true),
    isRecording: jest.fn<Spec['isRecording']>().mockReturnValue(false),
    requestMicrophonePermission: jest
      .fn<Spec['requestMicrophonePermission']>()
      .mockResolvedValue(true),
    addListener: jest.fn<Spec['addListener']>(),
    removeListeners: jest.fn<Spec['removeListeners']>(),
  };
}

// index.tsx keeps state (emitter, loaded model), so every test loads a fresh copy
async function load(nativeModule: Native | null = mockNativeModule()) {
  jest.resetModules();
  jest.doMock('../NativeTinyAsrRn', () => ({
    __esModule: true,
    default: nativeModule,
  }));
  const lib = await import('../index');
  const { DeviceEventEmitter, Platform } = await import('react-native');
  return {
    lib,
    native: nativeModule as Native,
    emit: (event: string, payload: unknown) =>
      DeviceEventEmitter.emit(event, payload),
    Platform,
  };
}

function nativeError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

const EN_ES = 'tinyasr-en-es-it-pt.tzf';
const FR_DE = 'tinyasr-fr-de.tzf';

beforeEach(() => {
  jest.restoreAllMocks();
});

describe('getModelPath, deleteModel, cancelDownload', () => {
  test('getModelPath passes the file name of the model', async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/fr-de.tzf');

    await expect(lib.getModelPath('fr-de')).resolves.toBe('/models/fr-de.tzf');
    expect(native.getModelPath).toHaveBeenCalledWith(FR_DE);
  });

  test('getModelPath uses en-es when no model is named', async () => {
    const { lib, native } = await load();

    await expect(lib.getModelPath()).resolves.toBeNull();
    expect(native.getModelPath).toHaveBeenCalledWith(EN_ES);
  });

  test('deleteModel passes the file name of the model', async () => {
    const { lib, native } = await load();

    await lib.deleteModel('ar');
    expect(native.deleteModel).toHaveBeenCalledWith('tinyasr-ar.tzf');
  });

  test('cancelDownload passes the file name and returns the native answer', async () => {
    const { lib, native } = await load();
    native.cancelDownload.mockResolvedValue(false);

    await expect(lib.cancelDownload('hi-ur')).resolves.toBe(false);
    expect(native.cancelDownload).toHaveBeenCalledWith('tinyasr-hi-mr-ur.tzf');
  });
});

describe('downloadModel', () => {
  test('downloads the URL, file name and hash of the model', async () => {
    const { lib, native } = await load();
    native.downloadModel.mockResolvedValue('/models/fr-de.tzf');

    await expect(lib.downloadModel('fr-de')).resolves.toBe('/models/fr-de.tzf');
    const { url, fileName, sha256 } = lib.MODELS['fr-de'];
    expect(native.downloadModel).toHaveBeenCalledWith(url, fileName, sha256);
  });

  test('downloads en-es when no model is named', async () => {
    const { lib, native } = await load();
    native.downloadModel.mockResolvedValue('/models/en-es.tzf');

    await lib.downloadModel();
    expect(native.downloadModel.mock.calls[0]?.[1]).toBe(EN_ES);
  });

  test('returns the path of a model that is already there without downloading', async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/en-es.tzf');
    const onProgress = jest.fn();

    await expect(lib.downloadModel('en-es', onProgress)).resolves.toBe(
      '/models/en-es.tzf'
    );
    expect(native.downloadModel).not.toHaveBeenCalled();
    expect(native.addListener).not.toHaveBeenCalled();
  });

  test('reports progress of this model only, until the download ends', async () => {
    const { lib, native, emit } = await load();
    let finish!: (path: string) => void;
    native.downloadModel.mockReturnValue(
      new Promise((resolve) => (finish = resolve))
    );
    const onProgress = jest.fn();

    const download = lib.downloadModel('en-es', onProgress);
    // Past the getModelPath() check
    await Promise.resolve();
    await Promise.resolve();
    expect(native.downloadModel).toHaveBeenCalled();

    const mine = {
      fileName: EN_ES,
      bytesWritten: 10,
      totalBytes: 100,
      progress: 0.1,
    };
    emit('TinyAsrRnDownloadProgress', mine);
    emit('TinyAsrRnDownloadProgress', { ...mine, fileName: FR_DE });
    expect(onProgress.mock.calls).toEqual([[mine]]);

    finish('/models/en-es.tzf');
    await expect(download).resolves.toBe('/models/en-es.tzf');

    emit('TinyAsrRnDownloadProgress', mine);
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  test('a failed download rejects with the native error and stops reporting progress', async () => {
    const { lib, native, emit } = await load();
    native.downloadModel.mockRejectedValue(
      nativeError('E_CANCELLED', 'Download cancelled')
    );
    const onProgress = jest.fn();

    await expect(lib.downloadModel('en-es', onProgress)).rejects.toMatchObject({
      code: 'E_CANCELLED',
      message: 'Download cancelled',
    });

    emit('TinyAsrRnDownloadProgress', { fileName: EN_ES });
    expect(onProgress).not.toHaveBeenCalled();
  });

  test('without onProgress no listener is registered', async () => {
    const { lib, native } = await load();
    native.downloadModel.mockResolvedValue('/models/en-es.tzf');

    await lib.downloadModel('en-es');
    expect(native.addListener).not.toHaveBeenCalled();
  });
});

describe('init', () => {
  test('loads the downloaded file of the named model', async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/fr-de.tzf');

    await lib.init({ model: 'fr-de' });
    expect(native.getModelPath).toHaveBeenCalledWith(FR_DE);
    expect(native.loadModel).toHaveBeenCalledWith('/models/fr-de.tzf');
  });

  test('loads en-es when called without options', async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/en-es.tzf');

    await lib.init();
    expect(native.getModelPath).toHaveBeenCalledWith(EN_ES);
    expect(native.loadModel).toHaveBeenCalledWith('/models/en-es.tzf');
  });

  test('rejects with E_MODEL when the model is not downloaded', async () => {
    const { lib, native } = await load();

    await expect(lib.init({ model: 'ar' })).rejects.toMatchObject({
      code: 'E_MODEL',
      message: "Model 'ar' is not downloaded. Call downloadModel('ar') first.",
    });
    expect(native.loadModel).not.toHaveBeenCalled();
  });

  test('modelPath is loaded as given, without looking up a registry model', async () => {
    const { lib, native } = await load();

    await lib.init({ modelPath: '/data/custom.tzf' });
    expect(native.getModelPath).not.toHaveBeenCalled();
    expect(native.loadModel).toHaveBeenCalledWith('/data/custom.tzf');
  });

  test('modelPath wins over model', async () => {
    const { lib, native } = await load();

    await lib.init({ model: 'fr-de', modelPath: '/data/custom.tzf' });
    expect(native.getModelPath).not.toHaveBeenCalled();
    expect(native.loadModel).toHaveBeenCalledWith('/data/custom.tzf');
  });

  test('a native load failure is passed on with its code', async () => {
    const { lib, native } = await load();
    native.loadModel.mockRejectedValue(nativeError('E_MODEL', 'Bad file'));

    await expect(
      lib.init({ modelPath: '/data/broken.tzf' })
    ).rejects.toMatchObject({ code: 'E_MODEL', message: 'Bad file' });
  });
});

describe('startRecording', () => {
  test('passes an empty options object by default', async () => {
    const { lib, native } = await load();

    await lib.startRecording();
    expect(native.startRecording).toHaveBeenCalledWith({});
  });

  test('passes the options through unchanged', async () => {
    const { lib, native } = await load();
    const options = {
      speechThreshold: 0.5,
      endSilenceMs: 900,
      livePartials: false,
      prompt: 'Zerodha, Kubernetes',
      language: 'es',
      audioFile: 'file:///data/sample.wav',
      foregroundService: false,
      notificationTitle: 'Listening',
    };

    await lib.startRecording(options);
    expect(native.startRecording).toHaveBeenCalledWith(options);
  });

  test("language 'auto' chooses from the languages of the loaded model", async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/hi-ur.tzf');
    await lib.init({ model: 'hi-ur' });

    const options = { language: 'auto' };
    await lib.startRecording(options);

    expect(native.startRecording).toHaveBeenCalledWith({
      language: 'auto',
      languages: ['hi', 'ur'],
    });
    // The caller's object is left as it was
    expect(options).toEqual({ language: 'auto' });
  });

  test("language 'auto' keeps the languages the caller gave", async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/en-es.tzf');
    await lib.init();

    await lib.startRecording({ language: 'auto', languages: ['en'] });
    expect(native.startRecording).toHaveBeenCalledWith({
      language: 'auto',
      languages: ['en'],
    });
  });

  test('a fixed language gets no languages list', async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/en-es.tzf');
    await lib.init();

    await lib.startRecording({ language: 'en' });
    expect(native.startRecording).toHaveBeenCalledWith({ language: 'en' });
  });

  test("language 'auto' with a custom modelPath gets no languages list", async () => {
    const { lib, native } = await load();
    await lib.init({ modelPath: '/data/custom.tzf' });

    await lib.startRecording({ language: 'auto' });
    expect(native.startRecording).toHaveBeenCalledWith({ language: 'auto' });
  });

  test('the languages follow the model of the last init()', async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/model.tzf');
    await lib.init({ model: 'en-es' });
    await lib.init({ model: 'fr-de' });

    await lib.startRecording({ language: 'auto' });
    expect(native.startRecording).toHaveBeenLastCalledWith({
      language: 'auto',
      languages: ['fr', 'de'],
    });

    await lib.init({ modelPath: '/data/custom.tzf' });
    await lib.startRecording({ language: 'auto' });
    expect(native.startRecording).toHaveBeenLastCalledWith({
      language: 'auto',
    });
  });

  test('rejects with E_NOT_INITIALIZED while init() is running', async () => {
    const { lib, native } = await load();
    let loaded!: () => void;
    native.loadModel.mockReturnValue(
      new Promise((resolve) => (loaded = resolve))
    );

    const init = lib.init({ modelPath: '/data/custom.tzf' });
    await expect(lib.startRecording()).rejects.toMatchObject({
      code: 'E_NOT_INITIALIZED',
    });
    expect(native.startRecording).not.toHaveBeenCalled();

    loaded();
    await init;
    await lib.startRecording();
    expect(native.startRecording).toHaveBeenCalledTimes(1);
  });

  test('a failed init() does not leave startRecording() blocked', async () => {
    const { lib, native } = await load();

    await expect(lib.init()).rejects.toMatchObject({ code: 'E_MODEL' });
    await lib.startRecording();
    expect(native.startRecording).toHaveBeenCalledTimes(1);
  });

  test('a native failure is passed on with its code', async () => {
    const { lib, native } = await load();
    native.startRecording.mockRejectedValue(
      nativeError('E_PERMISSION', 'Microphone permission denied')
    );

    await expect(lib.startRecording()).rejects.toMatchObject({
      code: 'E_PERMISSION',
      message: 'Microphone permission denied',
    });
  });
});

describe('choosing a model by language', () => {
  test('modelForLanguage prefers the tested models, then the smallest group', async () => {
    const { lib } = await load();

    expect(lib.modelForLanguage('en')).toBe('en-es');
    expect(lib.modelForLanguage('hi')).toBe('hi-ur');
    expect(lib.modelForLanguage('ru')).toBe('en-ru-uk');
    expect(lib.modelForLanguage('bn')).toBe('bn');
    expect(lib.modelForLanguage('fa')).toBe('fa');
    expect(lib.modelForLanguage('it')).toBe('en-es');
    expect(lib.modelForLanguage('zh')).toBe('zh');
    expect(lib.modelForLanguage('ZH-hans')).toBe('zh');
    expect(lib.modelForLanguage('no')).toBe('nl-sv-no-da-is-af');
    expect(lib.modelForLanguage('xx')).toBeUndefined();
  });

  test('every language of every model finds a model that has it', async () => {
    const { lib } = await load();

    for (const model of Object.values(lib.MODELS)) {
      for (const language of model.languages) {
        const found = lib.modelForLanguage(language);
        expect(found && lib.MODELS[found].languages).toContain(language);
      }
    }
  });

  test('downloadModel({ language }) downloads that model', async () => {
    const { lib, native } = await load();
    native.downloadModel.mockResolvedValue('/models/hi-ur.tzf');

    await lib.downloadModel({ language: 'ur' });
    expect(native.downloadModel).toHaveBeenCalledWith(
      lib.MODELS['hi-ur'].url,
      lib.MODELS['hi-ur'].fileName,
      lib.MODELS['hi-ur'].sha256
    );
  });

  test('init({ language }) loads the model and makes the language the default', async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/en-es.tzf');

    await lib.init({ language: 'es' });
    expect(native.getModelPath).toHaveBeenCalledWith(EN_ES);

    await lib.startRecording();
    expect(native.startRecording).toHaveBeenCalledWith({ language: 'es' });
    await lib.transcribeFile('talk.wav');
    expect(native.transcribeFile).toHaveBeenCalledWith('talk.wav', {
      language: 'es',
    });

    await lib.startRecording({ language: 'en' });
    expect(native.startRecording).toHaveBeenLastCalledWith({ language: 'en' });
  });

  test('a short code becomes the code of the model', async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/zh.tzf');

    await lib.init({ language: 'zh' });
    await lib.startRecording();
    expect(native.startRecording).toHaveBeenCalledWith({
      language: 'zh-Hans',
    });
  });

  test('a later init() without a language forgets the earlier one', async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/en-es.tzf');

    await lib.init({ language: 'es' });
    await lib.init();
    await lib.startRecording();
    expect(native.startRecording).toHaveBeenCalledWith({ language: 'en' });
  });

  test('several languages find the model that has them all', async () => {
    const { lib } = await load();

    expect(lib.modelForLanguage(['en', 'ru'])).toBe('en-ru-uk');
    expect(lib.modelForLanguage(['en', 'es'])).toBe('en-es');
    expect(lib.modelForLanguage(['en', 'pt'])).toBe('en-es');
    expect(lib.modelForLanguage(['tr', 'az'])).toBe('tr-az');
    expect(lib.modelForLanguage(['en', 'hi'])).toBeUndefined();
    expect(lib.modelForLanguage([])).toBeUndefined();
  });

  test('init({ languages }) loads the model and detects among them by default', async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/en-ru-uk.tzf');

    await lib.init({ languages: ['en', 'ru'] });
    expect(native.getModelPath).toHaveBeenCalledWith(
      lib.MODELS['en-ru-uk'].fileName
    );

    await lib.startRecording();
    expect(native.startRecording).toHaveBeenCalledWith({
      language: 'auto',
      languages: ['en', 'ru'],
    });
    await lib.transcribeFile('talk.wav');
    expect(native.transcribeFile).toHaveBeenCalledWith('talk.wav', {
      language: 'auto',
      languages: ['en', 'ru'],
    });

    // One call can still fix the language
    await lib.startRecording({ language: 'ru' });
    expect(native.startRecording).toHaveBeenLastCalledWith({ language: 'ru' });
  });

  test("init({ language: 'auto', languages }) means the same", async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/fr-de.tzf');

    await lib.init({ language: 'auto', languages: ['de', 'fr'] });
    expect(native.getModelPath).toHaveBeenCalledWith(FR_DE);
    await lib.startRecording();
    expect(native.startRecording).toHaveBeenCalledWith({
      language: 'auto',
      languages: ['de', 'fr'],
    });
  });

  test('downloadModel({ languages }) downloads the model that has them all', async () => {
    const { lib, native } = await load();
    native.downloadModel.mockResolvedValue('/models/en-ru-uk.tzf');

    await lib.downloadModel({ languages: ['ru', 'uk'] });
    expect(native.downloadModel).toHaveBeenCalledWith(
      lib.MODELS['en-ru-uk'].url,
      lib.MODELS['en-ru-uk'].fileName,
      lib.MODELS['en-ru-uk'].sha256
    );
  });

  test('languages that no single model has reject and say where each is', async () => {
    const { lib, native } = await load();

    await expect(lib.init({ languages: ['en', 'hi'] })).rejects.toMatchObject({
      code: 'E_MODEL',
      message: expect.stringContaining("'hi' is in hi-ur"),
    });
    expect(native.loadModel).not.toHaveBeenCalled();
  });

  test('a model with a language it does not have rejects at init()', async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/en-es.tzf');

    await expect(
      lib.init({ model: 'en-es', language: 'fr' })
    ).rejects.toMatchObject({
      code: 'E_MODEL',
      message: expect.stringContaining('It has: en, es'),
    });
    expect(native.loadModel).not.toHaveBeenCalled();

    await lib.init({ model: 'en-es', language: 'es' });
    await lib.startRecording();
    expect(native.startRecording).toHaveBeenCalledWith({ language: 'es' });
  });

  test('short codes work in a recording and a file too', async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/zh.tzf');
    await lib.init({ model: 'zh' });

    await lib.startRecording({ language: 'zh' });
    expect(native.startRecording).toHaveBeenCalledWith({
      language: 'zh-Hans',
    });
    await lib.transcribeFile('talk.wav', { language: 'ZH' });
    expect(native.transcribeFile).toHaveBeenCalledWith('talk.wav', {
      language: 'zh-Hans',
    });

    native.getModelPath.mockResolvedValue('/models/nl.tzf');
    await lib.init({ model: 'nl-sv-no-da-is-af' });
    await lib.startRecording({ language: 'auto', languages: ['no', 'sv'] });
    expect(native.startRecording).toHaveBeenLastCalledWith({
      language: 'auto',
      languages: ['no-Bokmål', 'sv'],
    });
  });

  test('a custom model file takes the language as given', async () => {
    const { lib, native } = await load();

    await lib.init({ modelPath: '/models/mine.tzf', language: 'xx' });
    await lib.startRecording();
    expect(native.startRecording).toHaveBeenCalledWith({ language: 'xx' });
  });

  test('an unknown language rejects with E_MODEL', async () => {
    const { lib, native } = await load();

    await expect(lib.init({ language: 'xx' })).rejects.toMatchObject({
      code: 'E_MODEL',
    });
    await expect(lib.downloadModel({ language: 'xx' })).rejects.toMatchObject({
      code: 'E_MODEL',
    });
    expect(native.loadModel).not.toHaveBeenCalled();
  });
});

describe('transcribeFile', () => {
  test('passes the path and options and resolves with the result', async () => {
    const { lib, native } = await load();

    const result = await lib.transcribeFile('talk.m4a', {
      language: 'es',
      prompt: 'Zerodha',
    });
    expect(native.transcribeFile).toHaveBeenCalledWith('talk.m4a', {
      language: 'es',
      prompt: 'Zerodha',
    });
    expect(result.segments[0]).toMatchObject({
      text: 'hello there',
      startMs: 0,
      endMs: 900,
    });
    expect(result.segments[0]!.words).toHaveLength(2);
  });

  test('without a language it uses the first one of the loaded model', async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/zh.tzf');
    await lib.init({ model: 'zh' });

    await lib.transcribeFile('talk.wav');
    expect(native.transcribeFile).toHaveBeenCalledWith('talk.wav', {
      language: 'zh-Hans',
    });
  });

  test("language 'auto' chooses from the languages of the loaded model", async () => {
    const { lib, native } = await load();
    native.getModelPath.mockResolvedValue('/models/hi-ur.tzf');
    await lib.init({ model: 'hi-ur' });

    await lib.transcribeFile('talk.wav', { language: 'auto' });
    expect(native.transcribeFile).toHaveBeenCalledWith('talk.wav', {
      language: 'auto',
      languages: ['hi', 'ur'],
    });
  });

  test('progress events reach the callback only while it runs', async () => {
    const { lib, native, emit } = await load();
    let finish: (value: Awaited<ReturnType<Spec['transcribeFile']>>) => void;
    native.transcribeFile.mockReturnValue(
      new Promise((resolve) => (finish = resolve))
    );
    const onProgress = jest.fn();

    const running = lib.transcribeFile('talk.wav', {}, onProgress);
    await Promise.resolve();
    emit('TinyAsrRnFileProgress', { progress: 0.5, positionMs: 500 });
    expect(onProgress).toHaveBeenCalledWith({ progress: 0.5, positionMs: 500 });

    finish!({
      text: '',
      segments: [],
      language: 'en',
      audioMs: 1000,
      elapsedMs: 50,
    });
    await running;
    emit('TinyAsrRnFileProgress', { progress: 1, positionMs: 1000 });
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  test('a native error rejects and removes the progress listener', async () => {
    const { lib, native, emit } = await load();
    native.transcribeFile.mockRejectedValue(
      nativeError('E_FILE', 'Not an audio file')
    );
    const onProgress = jest.fn();

    await expect(
      lib.transcribeFile('notes.txt', {}, onProgress)
    ).rejects.toMatchObject({ code: 'E_FILE' });
    emit('TinyAsrRnFileProgress', { progress: 0.5, positionMs: 500 });
    expect(onProgress).not.toHaveBeenCalled();
  });

  test('cancelTranscribeFile() resolves with whether one was running', async () => {
    const { lib } = await load();

    await expect(lib.cancelTranscribeFile()).resolves.toBe(true);
  });
});

describe('stopRecording, release, requestMicrophonePermission, state', () => {
  test('stopRecording resolves with the native transcript', async () => {
    const { lib, native } = await load();
    native.stopRecording.mockResolvedValue('hello world');

    await expect(lib.stopRecording()).resolves.toBe('hello world');
  });

  test('release frees the native model', async () => {
    const { lib, native } = await load();

    await lib.release();
    expect(native.releaseModel).toHaveBeenCalledTimes(1);
  });

  test('requestMicrophonePermission returns the native answer', async () => {
    const { lib, native } = await load();
    native.requestMicrophonePermission.mockResolvedValue(false);

    await expect(lib.requestMicrophonePermission()).resolves.toBe(false);
  });

  test('isInitialized and isRecording return the native state', async () => {
    const { lib, native } = await load();
    expect(lib.isInitialized()).toBe(false);
    expect(lib.isRecording()).toBe(false);

    native.isInitialized.mockReturnValue(true);
    native.isRecording.mockReturnValue(true);
    expect(lib.isInitialized()).toBe(true);
    expect(lib.isRecording()).toBe(true);
  });
});

describe('listeners', () => {
  const transcript = {
    id: 1,
    text: 'hello',
    isFinal: true,
    audioMs: 1200,
    latencyMs: 80,
    language: 'en',
  };

  test('each listener gets its own native event', async () => {
    const { lib, emit } = await load();
    const onTranscript = jest.fn();
    const onError = jest.fn();
    const onState = jest.fn();
    lib.addTranscriptListener(onTranscript);
    lib.addErrorListener(onError);
    lib.addRecordingStateListener(onState);

    emit('TinyAsrRnTranscript', transcript);
    emit('TinyAsrRnError', { code: 'E_RECORDING', message: 'Lost the mic' });
    emit('TinyAsrRnRecordingState', { state: 'interrupted' });

    expect(onTranscript.mock.calls).toEqual([[transcript]]);
    expect(onError.mock.calls).toEqual([
      [{ code: 'E_RECORDING', message: 'Lost the mic' }],
    ]);
    expect(onState.mock.calls).toEqual([[{ state: 'interrupted' }]]);
  });

  test('a removed listener is not called again, others still are', async () => {
    const { lib, emit } = await load();
    const first = jest.fn();
    const second = jest.fn();
    const subscription = lib.addTranscriptListener(first);
    lib.addTranscriptListener(second);

    emit('TinyAsrRnTranscript', transcript);
    subscription.remove();
    emit('TinyAsrRnTranscript', transcript);

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  });

  // iOS only sends events while the native module knows of a listener
  test('iOS: the native module is told of added and removed listeners', async () => {
    const { lib, native, Platform } = await load();
    expect(Platform.OS).toBe('ios');

    const subscription = lib.addTranscriptListener(() => {});
    expect(native.addListener).toHaveBeenCalledWith('TinyAsrRnTranscript');

    subscription.remove();
    expect(native.removeListeners).toHaveBeenCalledWith(1);
  });
});

describe('without the native module', () => {
  test('isInitialized and isRecording return false', async () => {
    const { lib } = await load(null);

    expect(lib.isInitialized()).toBe(false);
    expect(lib.isRecording()).toBe(false);
  });

  test('async calls reject with E_UNSUPPORTED', async () => {
    const { lib } = await load(null);

    for (const call of [
      () => lib.downloadModel(),
      () => lib.init(),
      () => lib.startRecording(),
    ]) {
      await expect(call()).rejects.toMatchObject({
        code: 'E_UNSUPPORTED',
        message: expect.stringContaining('native module not found'),
      });
    }
  });

  test('the message says what to do on each platform', async () => {
    const ios = await load(null);
    await expect(ios.lib.init()).rejects.toThrow('pod install');

    const android = await load(null);
    android.Platform.OS = 'android';
    await expect(android.lib.init()).rejects.toThrow(
      'Rebuild the app after installing.'
    );
  });

  test('adding a listener throws E_UNSUPPORTED', async () => {
    const { lib } = await load(null);

    expect(() => lib.addTranscriptListener(() => {})).toThrow(
      expect.objectContaining({ code: 'E_UNSUPPORTED' })
    );
  });

  test('the other Promise-returning calls reject instead of throwing', async () => {
    const { lib } = await load(null);

    for (const call of [
      () => lib.getModelPath(),
      () => lib.deleteModel('en-es'),
      () => lib.cancelDownload('en-es'),
      () => lib.release(),
      () => lib.stopRecording(),
      () => lib.requestMicrophonePermission(),
      () => lib.cancelTranscribeFile(),
    ]) {
      let result: Promise<unknown> | undefined;
      expect(() => (result = call())).not.toThrow();
      await expect(result).rejects.toMatchObject({ code: 'E_UNSUPPORTED' });
    }
  });
});

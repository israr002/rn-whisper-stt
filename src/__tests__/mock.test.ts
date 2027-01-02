import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import * as real from '../index';

jest.mock('../NativeTinyAsrRn', () => ({ __esModule: true, default: null }));

const load = () => {
  jest.resetModules();
  return require('../../mock');
};

describe('mock', () => {
  let mock: ReturnType<typeof load>;
  beforeEach(() => {
    mock = load();
  });

  test('has everything the library exports', () => {
    for (const name of Object.keys(real)) expect(mock).toHaveProperty(name);
  });

  test('has the same models and languages', () => {
    expect(Object.keys(mock.MODELS)).toEqual(Object.keys(real.MODELS));
    for (const [name, info] of Object.entries(real.MODELS)) {
      expect(mock.MODELS[name].languages).toEqual(info.languages);
    }
  });

  test('chooses the same model for a language', () => {
    const codes = new Set(['it', 'pt', 'mr', 'zh', 'xx']);
    for (const info of Object.values(real.MODELS)) {
      info.languages.forEach((l) => codes.add(l));
    }
    for (const code of codes) {
      expect(mock.modelForLanguage(code)).toBe(real.modelForLanguage(code));
    }
    expect(mock.modelForLanguage(['en', 'ru'])).toBe(
      real.modelForLanguage(['en', 'ru'])
    );
    expect(mock.modelForLanguage(['en', 'hi'])).toBeUndefined();
  });

  test('follows init, recording and release', async () => {
    expect(mock.isInitialized()).toBe(false);
    await mock.init({ language: 'en' });
    expect(mock.isInitialized()).toBe(true);
    await mock.startRecording();
    expect(mock.isRecording()).toBe(true);
    expect(await mock.stopRecording()).toBe('Hello there.');
    expect(mock.isRecording()).toBe(false);
    await mock.release();
    expect(mock.isInitialized()).toBe(false);
  });

  test('sends events to listeners until they are removed', () => {
    const listener = jest.fn();
    const subscription = mock.addTranscriptListener(listener);
    const event = {
      id: 1,
      text: 'hi',
      isFinal: true,
      audioMs: 500,
      latencyMs: 40,
      language: 'en',
      words: [{ text: 'hi', startMs: 100, endMs: 400 }],
    };
    mock.emitTranscript(event);
    subscription.remove();
    mock.emitTranscript(event);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(event);
  });

  test('transcribes a file with progress and word times', async () => {
    const onProgress = jest.fn();
    const result = await mock.transcribeFile('a.m4a', {}, onProgress);
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(result.segments[0].words).toHaveLength(2);
    mock.transcribeFile.mockResolvedValueOnce({ ...result, text: 'mine' });
    expect((await mock.transcribeFile('b.m4a')).text).toBe('mine');
  });
});

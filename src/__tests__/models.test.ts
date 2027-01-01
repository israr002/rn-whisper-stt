import { describe, expect, jest, test } from '@jest/globals';
import { MODELS, type ModelName } from '../index';

jest.mock('../NativeTinyAsrRn', () => ({ __esModule: true, default: null }));

const names = Object.keys(MODELS) as ModelName[];
const all = names.map((name) => MODELS[name]);

describe('MODELS', () => {
  test('has the documented models', () => {
    expect(names).toHaveLength(38);
    expect(names).toEqual(
      expect.arrayContaining(['ar', 'en-es', 'fr-de', 'hi-ur', 'ja', 'zh'])
    );
  });

  test.each(names)('%s is well-formed', (name) => {
    const model = MODELS[name];

    expect(model.languages.length).toBeGreaterThan(0);
    for (const language of model.languages) {
      // "en", "yue", or with a script or form: "zh-Hans", "no-Bokmål"
      expect(language).toMatch(/^[a-z]{2,3}(-\p{L}+)?$/u);
    }
    expect(new Set(model.languages).size).toBe(model.languages.length);

    // Stored unpacked, so no .gz
    expect(model.fileName).toMatch(/^[a-z0-9-]+\.tzf$/);

    // A fixed revision, never a branch
    expect(model.url).toMatch(
      /^https:\/\/huggingface\.co\/TelegramMessenger\/TinyASR\/resolve\/[0-9a-f]{40}\/models\/[a-z-]+\.tzf\.gz$/
    );

    expect(model.sha256).toMatch(/^[0-9a-f]{64}$/);

    expect(Number.isInteger(model.sizeBytes)).toBe(true);
    expect(model.sizeBytes).toBeGreaterThan(0);
  });

  test('file names, URLs and hashes are unique', () => {
    for (const key of ['fileName', 'url', 'sha256'] as const) {
      expect(new Set(all.map((model) => model[key])).size).toBe(all.length);
    }
  });

  test('the first language of a model name is its default language', () => {
    for (const name of names) {
      // "zh" starts with "zh-Hans", "ku" with "ku-Kurmanji"
      expect(MODELS[name].languages[0]!.split('-')[0]).toBe(name.split('-')[0]);
    }
  });
});

/* global jest */
/**
 * A stand-in for tinyasr.rn in Jest, where there is no native code and no model:
 *
 *   jest.mock('tinyasr.rn', () => require('tinyasr.rn/mock'));
 *
 * Every function is a jest.fn() that succeeds with a small, fixed result, so a test can check
 * how it was called or change what it returns:
 *
 *   TinyAsr.transcribeFile.mockResolvedValueOnce({ ...result, text: 'my text' });
 *
 * Listeners are kept: emitTranscript(), emitError() and emitRecordingState() call them, as the
 * library would during a recording.
 */

// The models and their languages, as MODELS in src/index.tsx (a test keeps the two the same)
const LANGUAGES = {
  'en-es': 'en es',
  'fr-de': 'fr de',
  'ar': 'ar',
  'hi-ur': 'hi ur',
  'am': 'am',
  'be': 'be',
  'bg-sr-hr-bs-sl-mk': 'bg sr hr bs sl mk',
  'bn': 'bn',
  'el': 'el',
  'en-fa': 'en fa',
  'en-km': 'en km',
  'en-ru-uk': 'en ru uk',
  'fa': 'fa',
  'gu-bn-pa-si-or-as': 'gu bn pa si or as',
  'he': 'he',
  'hu-fi-et': 'hu fi et',
  'id-ms': 'id ms',
  'ja': 'ja',
  'ka-hy': 'ka hy',
  'kk-ky': 'kk ky',
  'ko': 'ko',
  'ku': 'ku-Kurmanji ku-Sorani',
  'lt-lv': 'lt lv',
  'mn': 'mn',
  'my': 'my',
  'nl-sv-no-da-is-af': 'nl sv no-Bokmål da is af',
  'pl-cs-sk': 'pl cs sk',
  'ro-sq': 'ro sq',
  'ta-te-kn-ml': 'ta te kn ml',
  'tg': 'tg',
  'th-lo': 'th lo',
  'tk': 'tk',
  'tr-az': 'tr az',
  'tt-ba': 'tt ba',
  'uz': 'uz-Latn en',
  'vi': 'vi',
  'yue': 'yue',
  'zh': 'zh-Hans',
};

const MODELS = {};
for (const [model, languages] of Object.entries(LANGUAGES)) {
  MODELS[model] = {
    languages: languages.split(' '),
    fileName: `tinyasr-${model}.tzf`,
    url: `https://example.invalid/${model}.tzf.gz`,
    sizeBytes: 32000000,
    sha256: '0'.repeat(64),
  };
}

const TESTED_MODELS = ['en-es', 'fr-de', 'ar', 'hi-ur'];
const EXTRA_LANGUAGES = { it: 'en-es', pt: 'en-es', mr: 'hi-ur' };

function hasLanguage(model, language) {
  const wanted = String(language).trim().toLowerCase();
  return (
    EXTRA_LANGUAGES[wanted] === model ||
    MODELS[model].languages.some(
      (l) =>
        l.toLowerCase() === wanted || l.toLowerCase().split('-')[0] === wanted
    )
  );
}

// The same choice as the library's
function modelForLanguage(language) {
  const languages = typeof language === 'string' ? [language] : language;
  let best;
  let bestRank = Infinity;
  for (const model of Object.keys(MODELS)) {
    if (
      languages.length === 0 ||
      !languages.every((l) => hasLanguage(model, l))
    )
      continue;
    const rank = TESTED_MODELS.includes(model)
      ? 0
      : MODELS[model].languages.length;
    if (rank < bestRank) {
      best = model;
      bestRank = rank;
    }
  }
  return best;
}

const fileResult = {
  text: 'Hello there.',
  segments: [
    {
      text: 'Hello there.',
      startMs: 0,
      endMs: 900,
      words: [
        { text: 'Hello', startMs: 0, endMs: 400 },
        { text: 'there.', startMs: 450, endMs: 900 },
      ],
    },
  ],
  language: 'en',
  audioMs: 1000,
  elapsedMs: 50,
};

const listeners = { transcript: new Set(), error: new Set(), state: new Set() };

function listenerFor(kind) {
  return jest.fn((listener) => {
    listeners[kind].add(listener);
    return { remove: () => listeners[kind].delete(listener) };
  });
}

function emitterFor(kind) {
  return (event) => [...listeners[kind]].forEach((listener) => listener(event));
}

let initialized = false;
let recording = false;

// One subtitle per segment: enough to check that an app writes or shows subtitles
function subtitles(source, separator) {
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  const clock = (ms) =>
    `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:` +
    `${pad(Math.floor(ms / 1000) % 60)}${separator}${pad(Math.round(ms) % 1000, 3)}`;
  return (Array.isArray(source) ? source : source.segments)
    .map((piece) => {
      const words = piece.words || [];
      const startMs = piece.startMs ?? (words[0] ? words[0].startMs : 0);
      const endMs =
        piece.endMs ?? (words.length ? words[words.length - 1].endMs : startMs);
      return { startMs, endMs, text: piece.text };
    })
    .map((cue, i) => {
      const times = `${clock(cue.startMs)} --> ${clock(cue.endMs)}\n${cue.text}\n`;
      return separator === ',' ? `${i + 1}\n${times}` : times;
    })
    .join('\n');
}

// What useTranscription() returns: the same object every time, so a test can set its fields
const transcription = {
  text: '',
  partial: '',
  finals: [],
  isRecording: false,
  interrupted: false,
  error: undefined,
  start: jest.fn(async () => {}),
  stop: jest.fn(async () => 'Hello there.'),
  reset: jest.fn(),
};

module.exports = {
  MODELS,
  modelForLanguage: jest.fn(modelForLanguage),

  getModelPath: jest.fn(async () => '/models/model.tzf'),
  downloadModel: jest.fn(async (_model, onProgress) => {
    if (onProgress) {
      onProgress({
        fileName: 'model.tzf',
        bytesWritten: 32000000,
        totalBytes: 32000000,
        progress: 1,
      });
    }
    return '/models/model.tzf';
  }),
  deleteModel: jest.fn(async () => {}),
  cancelDownload: jest.fn(async () => false),

  init: jest.fn(async () => {
    initialized = true;
  }),
  isInitialized: jest.fn(() => initialized),
  release: jest.fn(async () => {
    initialized = false;
    recording = false;
  }),

  requestMicrophonePermission: jest.fn(async () => true),
  startRecording: jest.fn(async () => {
    recording = true;
  }),
  stopRecording: jest.fn(async () => {
    recording = false;
    return 'Hello there.';
  }),
  isRecording: jest.fn(() => recording),

  transcribeFile: jest.fn(async (_path, _options, onProgress) => {
    if (onProgress) {
      onProgress({
        progress: 1,
        positionMs: fileResult.audioMs,
        segment: fileResult.segments[0],
      });
    }
    return fileResult;
  }),
  cancelTranscribeFile: jest.fn(async () => false),

  addTranscriptListener: listenerFor('transcript'),
  addErrorListener: listenerFor('error'),
  addRecordingStateListener: listenerFor('state'),

  toSRT: jest.fn((source) => subtitles(source, ',')),
  toVTT: jest.fn((source) => `WEBVTT\n\n${subtitles(source, '.')}`),

  useModel: jest.fn(() => ({ ready: true, progress: 1 })),
  useTranscription: jest.fn(() => transcription),

  // Only in the mock: what the library would send during a recording
  emitTranscript: emitterFor('transcript'),
  emitError: emitterFor('error'),
  emitRecordingState: emitterFor('state'),
};

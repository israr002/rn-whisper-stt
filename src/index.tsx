import {
  NativeEventEmitter,
  Platform,
  type EmitterSubscription,
} from 'react-native';
import NativeTinyAsrRn, { type Spec } from './NativeTinyAsrRn';
import type { FileWord } from './subtitles';

export {
  toSRT,
  toVTT,
  type FileWord,
  type SubtitleOptions,
  type SubtitleSource,
} from './subtitles';
export {
  useModel,
  useTranscription,
  type ModelState,
  type Transcription,
} from './hooks';

/**
 * TinyASR models (Apache-2.0, https://huggingface.co/TelegramMessenger/TinyASR). A recording uses one
 * model; `languages` are its spoken languages, the default one first, by the codes `language` takes.
 *
 * Only `en-es`, `fr-de`, `ar` and `hi-ur` were tested with this library on phones, and they list
 * only the languages that were tested: their files also have Italian and Portuguese (`en-es`: "it",
 * "pt") and Marathi (`hi-ur`: "mr"). The other models list every language of their file, once:
 * some files have more codes, for another script or dialect of a language (see the README).
 *
 * `sizeBytes`: the download, which is unpacked on the device. URLs name a fixed revision, so a change
 * upstream can't break the downloads of released versions.
 */
export const MODELS: Record<ModelName, ModelInfo> = {
  'en-es': {
    languages: ['en', 'es'],
    fileName: 'tinyasr-en-es-it-pt.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/en-es-it-pt.tzf.gz',
    sizeBytes: 32_201_841,
    sha256: '7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20',
  },
  'fr-de': {
    languages: ['fr', 'de'],
    fileName: 'tinyasr-fr-de.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/fr-de.tzf.gz',
    sizeBytes: 32_274_593,
    sha256: 'bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226',
  },
  'ar': {
    languages: ['ar'],
    fileName: 'tinyasr-ar.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/ar.tzf.gz',
    sizeBytes: 31_288_180,
    sha256: 'ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3',
  },
  'hi-ur': {
    languages: ['hi', 'ur'],
    fileName: 'tinyasr-hi-mr-ur.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/hi-mr-ur.tzf.gz',
    sizeBytes: 31_845_582,
    sha256: 'e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed',
  },
  'am': {
    languages: ['am'],
    fileName: 'tinyasr-am.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/am.tzf.gz',
    sizeBytes: 36_730_123,
    sha256: '51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827',
  },
  'be': {
    languages: ['be'],
    fileName: 'tinyasr-be.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/be.tzf.gz',
    sizeBytes: 36_771_925,
    sha256: '550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744',
  },
  'bg-sr-hr-bs-sl-mk': {
    languages: ['bg', 'sr', 'hr', 'bs', 'sl', 'mk'],
    fileName: 'tinyasr-bg-sr-hr-bs-sl-mk.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/bg-sr-hr-bs-sl-mk.tzf.gz',
    sizeBytes: 36_792_910,
    sha256: '5a0818f88129b4ca15a6e5684901329a056661d9b8b8025d69ac8bb242d9d189',
  },
  'bn': {
    languages: ['bn'],
    fileName: 'tinyasr-bn.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/bn.tzf.gz',
    sizeBytes: 35_834_382,
    sha256: 'acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791',
  },
  'el': {
    languages: ['el'],
    fileName: 'tinyasr-el.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/el.tzf.gz',
    sizeBytes: 35_845_004,
    sha256: 'd3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361',
  },
  'en-fa': {
    languages: ['en', 'fa'],
    fileName: 'tinyasr-en-fa.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/en-fa.tzf.gz',
    sizeBytes: 30_111_631,
    sha256: '026ec5da9f9eede7619f2c18e1fe2766a389dd6368f998572d2edc7cb9e36411',
  },
  'en-km': {
    languages: ['en', 'km'],
    fileName: 'tinyasr-en-km.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/en-km.tzf.gz',
    sizeBytes: 30_127_841,
    sha256: '3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590',
  },
  'en-ru-uk': {
    languages: ['en', 'ru', 'uk'],
    fileName: 'tinyasr-en-ru-uk.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/en-ru-uk.tzf.gz',
    sizeBytes: 33_400_935,
    sha256: '5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53',
  },
  'fa': {
    languages: ['fa'],
    fileName: 'tinyasr-fa.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/fa.tzf.gz',
    sizeBytes: 35_815_690,
    sha256: '88dce8f9af55e337f325834222808017fe5764a35e5a8ac52375b4779808e71f',
  },
  'gu-bn-pa-si-or-as': {
    languages: ['gu', 'bn', 'pa', 'si', 'or', 'as'],
    fileName: 'tinyasr-gu-bn-pa-si-or-as.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/gu-bn-pa-si-or-as.tzf.gz',
    sizeBytes: 38_290_793,
    sha256: '5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d',
  },
  'he': {
    languages: ['he'],
    fileName: 'tinyasr-he.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/he.tzf.gz',
    sizeBytes: 37_799_563,
    sha256: 'dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365',
  },
  'hu-fi-et': {
    languages: ['hu', 'fi', 'et'],
    fileName: 'tinyasr-hu-fi-et.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/hu-fi-et.tzf.gz',
    sizeBytes: 37_774_766,
    sha256: '1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353',
  },
  'id-ms': {
    languages: ['id', 'ms'],
    fileName: 'tinyasr-id-ms.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/id-ms.tzf.gz',
    sizeBytes: 31_307_736,
    sha256: '5f4dc3a9a59b4ffbac3dfcef3cbd487c1859cb3967f38c1400e7a85230ae7eac',
  },
  'ja': {
    languages: ['ja'],
    fileName: 'tinyasr-ja.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/ja.tzf.gz',
    sizeBytes: 38_764_152,
    sha256: 'a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7',
  },
  'ka-hy': {
    languages: ['ka', 'hy'],
    fileName: 'tinyasr-ka-hy.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/ka-hy.tzf.gz',
    sizeBytes: 36_813_389,
    sha256: '28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b',
  },
  'kk-ky': {
    languages: ['kk', 'ky'],
    fileName: 'tinyasr-kk-ky.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/kk-ky.tzf.gz',
    sizeBytes: 37_766_858,
    sha256: '9af0bc3bb49824d7c5e02a9f81118b19d5d8984af75479a8ab18e8e0ccc7bd12',
  },
  'ko': {
    languages: ['ko'],
    fileName: 'tinyasr-ko.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/ko.tzf.gz',
    sizeBytes: 37_771_646,
    sha256: '90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0',
  },
  'ku': {
    languages: ['ku-Kurmanji', 'ku-Sorani'],
    fileName: 'tinyasr-ku.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/ku.tzf.gz',
    sizeBytes: 36_787_158,
    sha256: '142e1985f19571e75761fecd7d40d27d67f6c21090e4245cdebbb28205b08ae8',
  },
  'lt-lv': {
    languages: ['lt', 'lv'],
    fileName: 'tinyasr-lt-lv.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/lt-lv.tzf.gz',
    sizeBytes: 36_807_639,
    sha256: '908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991',
  },
  'mn': {
    languages: ['mn'],
    fileName: 'tinyasr-mn.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/mn.tzf.gz',
    sizeBytes: 36_715_471,
    sha256: '4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295',
  },
  'my': {
    languages: ['my'],
    fileName: 'tinyasr-my.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/my.tzf.gz',
    sizeBytes: 35_838_550,
    sha256: 'd0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce',
  },
  'nl-sv-no-da-is-af': {
    languages: ['nl', 'sv', 'no-Bokmål', 'da', 'is', 'af'],
    fileName: 'tinyasr-nl-sv-no-da-is-af.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/nl-sv-no-da-is-af.tzf.gz',
    sizeBytes: 38_278_216,
    sha256: 'f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234',
  },
  'pl-cs-sk': {
    languages: ['pl', 'cs', 'sk'],
    fileName: 'tinyasr-pl-cs-sk.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/pl-cs-sk.tzf.gz',
    sizeBytes: 31_813_763,
    sha256: '66ecf9a7b787e9dc77e8b1eb56357e38f309101ea8c531825b34961f8da891fd',
  },
  'ro-sq': {
    languages: ['ro', 'sq'],
    fileName: 'tinyasr-ro-sq.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/ro-sq.tzf.gz',
    sizeBytes: 36_809_390,
    sha256: '3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91',
  },
  'ta-te-kn-ml': {
    languages: ['ta', 'te', 'kn', 'ml'],
    fileName: 'tinyasr-ta-te-kn-ml.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/ta-te-kn-ml.tzf.gz',
    sizeBytes: 38_749_394,
    sha256: '650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853',
  },
  'tg': {
    languages: ['tg'],
    fileName: 'tinyasr-tg.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/tg.tzf.gz',
    sizeBytes: 36_742_394,
    sha256: '362f72d70df36b7c7dfeb78b440165d2c3035468dcb39eed0997aa371ebe2f69',
  },
  'th-lo': {
    languages: ['th', 'lo'],
    fileName: 'tinyasr-th-lo.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/th-lo.tzf.gz',
    sizeBytes: 36_804_870,
    sha256: '0293cfe94a3a344c308365e348570427d6436f7bcc737da961d69eedc4c2b7d8',
  },
  'tk': {
    languages: ['tk'],
    fileName: 'tinyasr-tk.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/tk.tzf.gz',
    sizeBytes: 36_778_359,
    sha256: '17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967',
  },
  'tr-az': {
    languages: ['tr', 'az'],
    fileName: 'tinyasr-tr-az.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/tr-az.tzf.gz',
    sizeBytes: 31_313_496,
    sha256: '8c24de3262e4615cb0734a32be7ebf9e48eaddf60d9a9bfd4f95d16bb0691a78',
  },
  'tt-ba': {
    languages: ['tt', 'ba'],
    fileName: 'tinyasr-tt-ba.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/tt-ba.tzf.gz',
    sizeBytes: 37_754_681,
    sha256: '3417ec872ce7cd9fff0935534a01d788d05b66d5c3e1b6c84f2b46d020442052',
  },
  'uz': {
    languages: ['uz-Latn', 'en'],
    fileName: 'tinyasr-uz.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/uz.tzf.gz',
    sizeBytes: 34_192_838,
    sha256: '28593eb4d94907077162a508c3953913e25ee1ae7e1c49888812e86e4a955546',
  },
  'vi': {
    languages: ['vi'],
    fileName: 'tinyasr-vi.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/vi.tzf.gz',
    sizeBytes: 36_794_068,
    sha256: '57435cb0ccc03aabd571b15fe550dcb5474f7abc75d4e7f541aaa7d5cf6d25fe',
  },
  'yue': {
    languages: ['yue'],
    fileName: 'tinyasr-yue.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/yue.tzf.gz',
    sizeBytes: 39_728_127,
    sha256: '8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e',
  },
  'zh': {
    languages: ['zh-Hans'],
    fileName: 'tinyasr-zh.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/zh.tzf.gz',
    sizeBytes: 37_248_428,
    sha256: '533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59',
  },
};

export type ModelName =
  | 'en-es'
  | 'fr-de'
  | 'ar'
  | 'hi-ur'
  | 'am'
  | 'be'
  | 'bg-sr-hr-bs-sl-mk'
  | 'bn'
  | 'el'
  | 'en-fa'
  | 'en-km'
  | 'en-ru-uk'
  | 'fa'
  | 'gu-bn-pa-si-or-as'
  | 'he'
  | 'hu-fi-et'
  | 'id-ms'
  | 'ja'
  | 'ka-hy'
  | 'kk-ky'
  | 'ko'
  | 'ku'
  | 'lt-lv'
  | 'mn'
  | 'my'
  | 'nl-sv-no-da-is-af'
  | 'pl-cs-sk'
  | 'ro-sq'
  | 'ta-te-kn-ml'
  | 'tg'
  | 'th-lo'
  | 'tk'
  | 'tr-az'
  | 'tt-ba'
  | 'uz'
  | 'vi'
  | 'yue'
  | 'zh';

export type ModelInfo = {
  languages: readonly string[];
  fileName: string;
  url: string;
  sizeBytes: number;
  /** Of the downloaded file, which is checked against it */
  sha256: string;
};

/** Used when no model is named */
const DEFAULT_MODEL: ModelName = 'en-es';

/** Tested on phones: preferred when several models have a language */
const TESTED_MODELS: readonly ModelName[] = ['en-es', 'fr-de', 'ar', 'hi-ur'];

/** In the files of the tested models, but not in their `languages` (see MODELS) */
const EXTRA_LANGUAGES: Record<string, ModelName> = {
  it: 'en-es',
  pt: 'en-es',
  mr: 'hi-ur',
};

/** `language` as `model` spells it, or undefined: "zh" is "zh-Hans", "no" is "no-Bokmål" */
function codeIn(model: ModelName, language: string): string | undefined {
  const wanted = language.trim().toLowerCase();
  if (EXTRA_LANGUAGES[wanted] === model) return wanted;
  const { languages } = MODELS[model];
  return (
    languages.find((l) => l.toLowerCase() === wanted) ??
    languages.find((l) => l.toLowerCase().split('-')[0] === wanted)
  );
}

/** The model that has all of `languages`, and their codes in it */
function findModel(
  languages: readonly string[]
): { model: ModelName; languages: string[] } | undefined {
  let best: { model: ModelName; languages: string[]; rank: number } | undefined;
  for (const model of Object.keys(MODELS) as ModelName[]) {
    const codes = languages.map((language) => codeIn(model, language));
    if (codes.length === 0 || codes.includes(undefined)) continue;
    // A tested model first, then the one with the fewest other languages
    const rank = TESTED_MODELS.includes(model)
      ? 0
      : MODELS[model].languages.length;
    if (!best || rank < best.rank) {
      best = { model, languages: codes as string[], rank };
    }
  }
  return best;
}

/**
 * The model to use for a language: `modelForLanguage('hi')` is `'hi-ur'`. For several languages,
 * the model that has them all: `modelForLanguage(['en', 'ru'])` is `'en-ru-uk'`. Where more than
 * one model fits, it is one of the four tested on phones, or else the one with the fewest other
 * languages. `undefined` if no model fits.
 *
 * The choice can change in a later version, for example when a better model for a language is
 * published. Name the model yourself (`init({ model })`) to keep using the same one.
 */
export function modelForLanguage(
  language: string | readonly string[]
): ModelName | undefined {
  return findModel(typeof language === 'string' ? [language] : language)?.model;
}

function languageModel(languages: readonly string[]) {
  const found = findModel(languages);
  if (found) return found;
  if (languages.length === 1) {
    throw codedError(
      'E_MODEL',
      `No model has the language '${languages[0]}'. See MODELS for the languages of each model.`
    );
  }
  const where = languages.map((language) => {
    const models = (Object.keys(MODELS) as ModelName[]).filter((model) =>
      codeIn(model, language)
    );
    return `'${language}' is in ${models.length ? models.join(', ') : 'no model'}`;
  });
  throw codedError(
    'E_MODEL',
    `No single model has ${languages.map((l) => `'${l}'`).join(' and ')}: ${where.join('; ')}.`
  );
}

/** What downloadModel() and init() take to choose a model by language */
type LanguageChoice = { language?: string; languages?: readonly string[] };

/** The languages a choice names: the fixed one first. Empty when it names none */
function chosenLanguages(choice: LanguageChoice): string[] {
  const fixed =
    choice.language && choice.language.trim().toLowerCase() !== 'auto'
      ? [choice.language]
      : [];
  return [...fixed, ...(choice.languages ?? [])];
}

export type RecordingOptions = {
  /** Silero VAD probability that starts speech. Default 0.45 */
  speechThreshold?: number;
  /** VAD probability below which audio counts as silence. Default 0.3 */
  silenceThreshold?: number;
  /** Pause that ends an utterance. Default 700 */
  endSilenceMs?: number;
  /** Shorter utterances wait to merge with the next one. Default 1000 */
  minUtteranceMs?: number;
  /** Force a cut after this long, at most 29000. Default 20000 */
  maxUtteranceMs?: number;
  /** Audio kept from before speech onset. Default 800 */
  preRollMs?: number;
  /** Emit partial results while someone is speaking. Default true */
  livePartials?: boolean;
  /** Minimum time between partial results. Default 600 */
  partialIntervalMs?: number;
  /**
   * Names and terms you expect, separated by commas, e.g. "Israr Khan, Zerodha, Kubernetes": they are
   * preferred over similar-sounding words. Common words are ignored.
   */
  prompt?: string;
  /**
   * Spoken language: a code of the loaded model ("en", "es", "zh-Hans", ...; see MODELS), or "auto" to
   * detect it for each utterance. Default: the model's first language, or "auto" when `languages` has
   * several.
   *
   * Each utterance keeps the first language detected with confidence; short utterances that can't be
   * told apart reuse the last confident one. Hindi and Urdu sound alike: set one of them if you can.
   */
  language?: string;
  /** With `language: "auto"`: the languages to choose from. Default: the model's `languages`. */
  languages?: readonly string[];
  /**
   * Testing and benchmarks: stream this 16 kHz mono 16-bit WAV through the pipeline in real time
   * instead of the microphone (no microphone permission needed). Absolute path, file:// URL, or a
   * relative path: under Documents on iOS, under the app's external files dir on Android.
   */
  audioFile?: string;
  /**
   * Android: run a microphone foreground service so transcription continues with the app
   * in the background or the screen off. Default true, or false if the app's manifest leaves the
   * service out (the Expo plugin's `backgroundAudio: false`); asking for it then fails.
   */
  foregroundService?: boolean;
  /** Android foreground-service notification text. */
  notificationTitle?: string;
  notificationText?: string;
};

export type TranscriptEvent = {
  /** Utterance id within the current recording; a partial is replaced by the final with the same id */
  id: number;
  text: string;
  isFinal: boolean;
  /** Length of the audio that was transcribed */
  audioMs: number;
  /** Time from the end of the utterance (or partial snapshot) to the result */
  latencyMs: number;
  /** Code of the language the text was transcribed as (detected with "auto") */
  language: string;
  /**
   * The words of `text` with their times, counted in the audio recorded since startRecording()
   * (time the microphone was taken away, for example by a phone call, isn't counted). A partial
   * has the words found so far; the final has the ones to keep.
   */
  words: FileWord[];
};

export type FileOptions = {
  /** As for a recording, but "auto" is detected once, from the first 30 s, for the whole file. */
  language?: string;
  /** With `language: "auto"`: the languages to choose from. Default: the model's `languages`. */
  languages?: readonly string[];
  /** Names and terms you expect, separated by commas: see RecordingOptions.prompt. */
  prompt?: string;
};

/** A sentence, or a part of a long one, and where it is in the file. */
export type FileSegment = {
  text: string;
  startMs: number;
  endMs: number;
  /** Its words, with punctuation attached. In languages written without spaces, often one character each */
  words: FileWord[];
};

export type FileProgressEvent = {
  /** 0..1 of the file's audio, or -1 when the file doesn't say how long it is */
  progress: number;
  /** How much of the audio has been read */
  positionMs: number;
  /** Text that is new since the last event, if any */
  segment?: FileSegment;
};

export type FileResult = {
  /** The segments' text, joined with spaces */
  text: string;
  segments: FileSegment[];
  /** Code of the language it was transcribed as (detected with "auto") */
  language: string;
  /** Length of the audio */
  audioMs: number;
  /** Time it took, decoding included */
  elapsedMs: number;
};

export type DownloadProgressEvent = {
  fileName: string;
  bytesWritten: number;
  totalBytes: number;
  /** 0..1, or -1 when the server didn't send a size */
  progress: number;
};

export type TinyAsrErrorCode =
  | 'E_UNSUPPORTED'
  | 'E_NOT_INITIALIZED'
  | 'E_MODEL'
  | 'E_DOWNLOAD'
  | 'E_CANCELLED'
  | 'E_PERMISSION'
  | 'E_ALREADY_RECORDING'
  | 'E_RECORDING'
  | 'E_FILE'
  | 'E_BUSY';

export type ErrorEvent = { code: TinyAsrErrorCode; message: string };

/**
 * "interrupted": the system took the microphone (a phone call, Siri, an alarm, another app's
 * audio). Recording is paused, not stopped: no transcripts arrive until "resumed", which follows
 * automatically when the system gives the microphone back.
 */
export type RecordingStateEvent = { state: 'interrupted' | 'resumed' };

const EVENTS = {
  transcript: 'TinyAsrRnTranscript',
  error: 'TinyAsrRnError',
  downloadProgress: 'TinyAsrRnDownloadProgress',
  recordingState: 'TinyAsrRnRecordingState',
  fileProgress: 'TinyAsrRnFileProgress',
} as const;

function native(): Spec {
  if (!NativeTinyAsrRn) {
    const error = new Error(
      'tinyasr.rn: native module not found. ' +
        (Platform.OS === 'ios'
          ? 'Run `pod install` in ios/ and rebuild the app.'
          : 'Rebuild the app after installing.') +
        " It needs the New Architecture and doesn't work in Expo Go (use a development build)."
    ) as Error & { code: TinyAsrErrorCode };
    error.code = 'E_UNSUPPORTED';
    throw error;
  }
  return NativeTinyAsrRn;
}

let emitter: NativeEventEmitter | undefined;
function events(): NativeEventEmitter {
  emitter ??= new NativeEventEmitter(native());
  return emitter;
}

/** Path of a downloaded model, or null if it hasn't been downloaded yet. */
export async function getModelPath(
  model: ModelName = DEFAULT_MODEL
): Promise<string | null> {
  return native().getModelPath(MODELS[model].fileName);
}

/**
 * Downloads a model once and caches it in app storage (no-op if already present).
 * Resolves with the model's absolute path. Pass a model's name, `{ language: 'hi' }` for the
 * model of a language, or `{ languages: ['en', 'ru'] }` for the model that has them all (see
 * modelForLanguage).
 *
 * If the connection drops, it retries and continues from the bytes already downloaded; it gives
 * up after about 30 s without progress (E_DOWNLOAD). The partial file is kept, so calling it
 * again continues where it stopped. Calling it again while it's running joins that download.
 */
export async function downloadModel(
  model: ModelName | LanguageChoice = DEFAULT_MODEL,
  onProgress?: (event: DownloadProgressEvent) => void
): Promise<string> {
  let name: ModelName;
  if (typeof model === 'string') {
    name = model;
  } else {
    const wanted = chosenLanguages(model);
    name = wanted.length ? languageModel(wanted).model : DEFAULT_MODEL;
  }
  const { fileName, url, sha256 } = MODELS[name];
  const existing = await native().getModelPath(fileName);
  if (existing) return existing;

  const sub = onProgress
    ? events().addListener(
        EVENTS.downloadProgress,
        (e: DownloadProgressEvent) => {
          if (e.fileName === fileName) onProgress(e);
        }
      )
    : undefined;
  try {
    return await native().downloadModel(url, fileName, sha256);
  } finally {
    sub?.remove();
  }
}

/** Deletes a downloaded model, and cancels and discards a download of it in progress. */
export async function deleteModel(model: ModelName): Promise<void> {
  return native().deleteModel(MODELS[model].fileName);
}

/**
 * Cancels a running `downloadModel()` of this model: that promise rejects with `E_CANCELLED`, and
 * the partial download is discarded. Resolves with whether a download was running.
 */
export async function cancelDownload(model: ModelName): Promise<boolean> {
  return native().cancelDownload(MODELS[model].fileName);
}

/**
 * Loads a model. Pass one of:
 * - `language`: the model of a language (see modelForLanguage), e.g. `init({ language: 'hi' })`
 * - `languages`: the model that has them all, e.g. `init({ languages: ['en', 'ru'] })`
 * - `model`: a downloaded registry model by name
 * - `modelPath`: your own unpacked TinyASR (.tzf) file (e.g. bundled with the app)
 *
 * `language` and `languages` are also what recordings and files use unless they say otherwise:
 * after `init({ language: 'es' })`, `startRecording()` transcribes Spanish, and after
 * `init({ languages: ['en', 'ru'] })` it detects English or Russian for each sentence. They can
 * be combined with `model`, which must have them.
 */
export async function init(
  options: {
    model?: ModelName;
    language?: string;
    languages?: readonly string[];
    modelPath?: string;
  } = {}
): Promise<void> {
  loading++;
  try {
    let path = options.modelPath;
    const wanted = chosenLanguages(options);
    let model: ModelName | undefined;
    let codes = wanted;
    if (path) {
      // A custom file: its languages aren't known here
    } else if (options.model) {
      model = options.model;
      const has = wanted.map((language) => codeIn(options.model!, language));
      const missing = wanted.filter((_, i) => !has[i]);
      if (missing.length) {
        throw codedError(
          'E_MODEL',
          `Model '${model}' doesn't have ${missing.map((l) => `'${l}'`).join(', ')}. It has: ${MODELS[model].languages.join(', ')}.`
        );
      }
      codes = has as string[];
    } else if (wanted.length) {
      ({ model, languages: codes } = languageModel(wanted));
    } else {
      model = DEFAULT_MODEL;
    }
    if (model) {
      path = (await native().getModelPath(MODELS[model].fileName)) ?? undefined;
      if (!path) {
        throw codedError(
          'E_MODEL',
          `Model '${model}' is not downloaded. Call downloadModel('${model}') first.`
        );
      }
    }
    await native().loadModel(path!);
    loadedModel = model;
    const fixed =
      options.language && options.language.trim().toLowerCase() !== 'auto';
    if (fixed) {
      defaults = { language: codes[0] };
    } else if (codes.length) {
      defaults = { language: 'auto', languages: codes };
    } else if (options.language) {
      defaults = { language: 'auto' }; // "auto" alone: among the model's languages
    } else {
      defaults = {};
    }
  } finally {
    loading--;
  }
}

/** init() calls in progress. Native code only knows of one once the file has been found */
let loading = 0;

function codedError(code: TinyAsrErrorCode, message: string) {
  return Object.assign(new Error(message), { code });
}

/** Registry model loaded by the last init() (undefined for a custom modelPath) */
let loadedModel: ModelName | undefined;

/** `language` and `languages` of the last init(), as the model spells them */
let defaults: { language?: string; languages?: string[] } = {};

/**
 * The language options a recording or file runs with: its own, or else init()'s, or else the
 * model's first language. Short codes become the model's ("zh" to "zh-Hans").
 */
function withLanguage<T extends LanguageChoice>(options: T): T {
  let { language, languages } = options;
  if (!language && !languages) {
    ({ language, languages } = defaults);
    // Native code would take the file's first language, which is English in `uz`
    if (!language && loadedModel) language = MODELS[loadedModel].languages[0];
  }
  if (loadedModel) {
    const model = loadedModel;
    if (language === 'auto' && !languages) {
      // The file may have more: languages that aren't tested, or other spellings of these
      languages = MODELS[model].languages;
    }
    if (language && language !== 'auto') {
      language = codeIn(model, language) ?? language;
    }
    languages = languages?.map((code) => codeIn(model, code) ?? code);
  }
  if (language === options.language && languages === options.languages) {
    return options;
  }
  return {
    ...options,
    ...(language !== undefined ? { language } : {}),
    ...(languages !== undefined ? { languages } : {}),
  };
}

export function isInitialized(): boolean {
  return NativeTinyAsrRn?.isInitialized() ?? false;
}

/** Frees the model. Call init() again before recording. */
export async function release(): Promise<void> {
  return native().releaseModel();
}

/**
 * Starts continuous transcription from the microphone. Results arrive through
 * addTranscriptListener. Requires microphone permission: see requestMicrophonePermission().
 */
export async function startRecording(
  options: RecordingOptions = {}
): Promise<void> {
  if (loading > 0) {
    throw codedError(
      'E_NOT_INITIALIZED',
      'The model is still loading: wait for init() to finish before startRecording()'
    );
  }
  options = withLanguage(options);
  // Codegen's type has a mutable array
  return native().startRecording(
    options as Parameters<Spec['startRecording']>[0]
  );
}

/**
 * Transcribes an audio file without playing it: the file is decoded and recognized as fast as the
 * phone can, a few seconds at a time, so its length costs no memory. Resolves when it is done.
 *
 * `path`: an absolute path or file:// URL (on Android also a content:// URI), or a path relative
 * to Documents on iOS and to the app's external files dir on Android. Formats are the ones the
 * platform decodes: WAV, M4A (AAC) and MP3 on both, of any sample rate, mono or stereo.
 *
 * One file at a time, and not while recording: it rejects with `E_ALREADY_RECORDING` during a
 * recording and `E_BUSY` during another file, and `startRecording()`, `init()` and `release()`
 * reject with `E_BUSY` until it ends. `E_FILE`: the file is missing or isn't audio the platform
 * can decode. Keep the app in the foreground while it runs.
 */
export async function transcribeFile(
  path: string,
  options: FileOptions = {},
  onProgress?: (event: FileProgressEvent) => void
): Promise<FileResult> {
  if (loading > 0) {
    throw codedError(
      'E_NOT_INITIALIZED',
      'The model is still loading: wait for init() to finish before transcribeFile()'
    );
  }
  options = withLanguage(options);
  const sub = onProgress
    ? events().addListener(EVENTS.fileProgress, onProgress)
    : undefined;
  try {
    // Codegen's type has a mutable array
    return await native().transcribeFile(
      path,
      options as Parameters<Spec['transcribeFile']>[1]
    );
  } finally {
    sub?.remove();
  }
}

/**
 * Cancels the running `transcribeFile()`: that promise rejects with `E_CANCELLED` once the piece
 * being recognized is done. Resolves with whether a file was being transcribed.
 */
export async function cancelTranscribeFile(): Promise<boolean> {
  return native().cancelTranscribeFile();
}

/** Stops recording; resolves with the full transcript once the last utterance is done. */
export async function stopRecording(): Promise<string> {
  return native().stopRecording();
}

/**
 * Asks for microphone access if it hasn't been decided yet; resolves with whether it's granted.
 * Android 13+ apps should also request POST_NOTIFICATIONS so the recording notification shows.
 */
export async function requestMicrophonePermission(): Promise<boolean> {
  return native().requestMicrophonePermission();
}

export function isRecording(): boolean {
  return NativeTinyAsrRn?.isRecording() ?? false;
}

export function addTranscriptListener(
  listener: (event: TranscriptEvent) => void
): EmitterSubscription {
  return events().addListener(EVENTS.transcript, listener);
}

export function addErrorListener(
  listener: (event: ErrorEvent) => void
): EmitterSubscription {
  return events().addListener(EVENTS.error, listener);
}

/** Called when the system interrupts recording and when recording resumes. See RecordingStateEvent. */
export function addRecordingStateListener(
  listener: (event: RecordingStateEvent) => void
): EmitterSubscription {
  return events().addListener(EVENTS.recordingState, listener);
}

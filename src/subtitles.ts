/** A word and when it is spoken: in the file, or in a recording's audio. */
export type FileWord = {
  text: string;
  startMs: number;
  endMs: number;
};

/**
 * What toSRT() and toVTT() read: the segments of a file result, or the final events of a
 * recording. A piece without `words` needs `startMs` and `endMs`.
 */
export type SubtitleSource = {
  text: string;
  words?: readonly FileWord[];
  startMs?: number;
  endMs?: number;
};

export type SubtitleOptions = {
  /** The most characters in a subtitle. Default 80, about two lines on a screen */
  maxChars?: number;
  /** The longest a subtitle stays, in milliseconds. Default 7000 */
  maxDurationMs?: number;
};

type Cue = { startMs: number; endMs: number; text: string };

/**
 * Splits each piece into subtitles at word boundaries. The text of a subtitle is cut from the
 * piece's own text, so punctuation and spacing stay as written, also in languages written
 * without spaces.
 */
function cues(
  source: readonly SubtitleSource[] | { segments: readonly SubtitleSource[] },
  options: SubtitleOptions
): Cue[] {
  const pieces = 'segments' in source ? source.segments : source;
  const maxChars = Math.max(1, options.maxChars ?? 80);
  const maxDurationMs = Math.max(1, options.maxDurationMs ?? 7000);
  const out: Cue[] = [];

  for (const piece of pieces) {
    const text = piece.text.replace(/\s*\n\s*/g, ' ').trim();
    if (!text) continue;
    const words = piece.words ?? [];

    // Where each word is in the text. A word that can't be found makes the piece one subtitle
    const at: { from: number; to: number; word: FileWord }[] = [];
    let position = 0;
    for (const word of words) {
      const from = text.indexOf(word.text, position);
      if (!word.text || from < 0) break;
      position = from + word.text.length;
      at.push({ from, to: position, word });
    }
    if (at.length === 0 || at.length !== words.length) {
      const startMs = piece.startMs ?? words[0]?.startMs;
      const endMs = piece.endMs ?? words[words.length - 1]?.endMs;
      if (startMs !== undefined && endMs !== undefined) {
        out.push({ startMs, endMs, text });
      }
      continue;
    }

    // Words [from, to) as one subtitle if they fit, else as two halves of about the same
    // length, cut after a comma or a full stop when one is near the middle. Filling each
    // subtitle to the limit instead would leave a word or two alone at the end of a sentence
    const emit = (from: number, to: number) => {
      const start = at[from]!;
      const last = at[to - 1]!;
      const fits =
        last.to - start.from <= maxChars &&
        last.word.endMs - start.word.startMs <= maxDurationMs;
      if (fits || to - from === 1) {
        out.push({
          startMs: start.word.startMs,
          endMs: last.word.endMs,
          // Up to the next word, so that closing punctuation stays with its subtitle
          text: text.slice(from === 0 ? 0 : start.from, at[to]?.from).trim(),
        });
        return;
      }
      const length = last.to - start.from;
      let cut = from + 1;
      let best = Infinity;
      for (let i = from + 1; i < to; i++) {
        const before = at[i - 1]!;
        const uneven = Math.abs(2 * (before.to - start.from) - length);
        const between = text.slice(before.from, at[i]!.from);
        const cost = /[,;:.!?，。、；：！？]\s*$/.test(between)
          ? uneven - length / 4
          : uneven;
        if (cost < best) {
          best = cost;
          cut = i;
        }
      }
      emit(from, cut);
      emit(cut, to);
    };
    emit(0, at.length);
  }

  // In order, each one visible for a moment, none running into the next
  out.sort((a, b) => a.startMs - b.startMs);
  out.forEach((cue, i) => {
    const next = out[i + 1];
    cue.endMs = Math.max(cue.endMs, cue.startMs + 1);
    if (next && cue.endMs > next.startMs) {
      cue.endMs = Math.max(cue.startMs + 1, next.startMs);
    }
  });
  return out;
}

function clock(ms: number, separator: string): string {
  const total = Math.max(0, Math.round(ms));
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return (
    `${pad(Math.floor(total / 3_600_000))}:${pad(Math.floor(total / 60_000) % 60)}:` +
    `${pad(Math.floor(total / 1000) % 60)}${separator}${pad(total % 1000, 3)}`
  );
}

/**
 * Subtitles in SubRip format (.srt) from a file result, its segments, or the final transcript
 * events of a recording:
 *
 *     const result = await transcribeFile(path);
 *     const srt = toSRT(result);
 */
export function toSRT(
  source: readonly SubtitleSource[] | { segments: readonly SubtitleSource[] },
  options: SubtitleOptions = {}
): string {
  return cues(source, options)
    .map(
      (cue, i) =>
        `${i + 1}\n${clock(cue.startMs, ',')} --> ${clock(cue.endMs, ',')}\n${cue.text}\n`
    )
    .join('\n');
}

/** Subtitles in WebVTT format (.vtt), for web players and `<track>`. See toSRT(). */
export function toVTT(
  source: readonly SubtitleSource[] | { segments: readonly SubtitleSource[] },
  options: SubtitleOptions = {}
): string {
  const body = cues(source, options)
    .map(
      (cue) =>
        `${clock(cue.startMs, '.')} --> ${clock(cue.endMs, '.')}\n${cue.text.replace(/-->/g, '->')}\n`
    )
    .join('\n');
  return `WEBVTT\n\n${body}`;
}

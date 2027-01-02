import { describe, expect, test } from '@jest/globals';
import { toSRT, toVTT } from '../subtitles';

const words = (text: string, startMs: number, each = 300, gap = 100) =>
  text.split(' ').map((word, i) => ({
    text: word,
    startMs: startMs + i * (each + gap),
    endMs: startMs + i * (each + gap) + each,
  }));

describe('subtitles', () => {
  test('writes one numbered SRT subtitle per short segment', () => {
    const segments = [
      {
        text: 'Hello there.',
        startMs: 500,
        endMs: 1200,
        words: words('Hello there.', 500),
      },
      {
        text: 'How are you?',
        startMs: 3_725_004,
        endMs: 3_726_104,
        words: words('How are you?', 3_725_004),
      },
    ];
    expect(toSRT(segments)).toBe(
      '1\n00:00:00,500 --> 00:00:01,200\nHello there.\n\n' +
        '2\n01:02:05,004 --> 01:02:06,104\nHow are you?\n'
    );
  });

  test('takes a file result as well as its segments', () => {
    const segments = [
      { text: 'Hi.', startMs: 0, endMs: 300, words: words('Hi.', 0) },
    ];
    const result = {
      text: 'Hi.',
      segments,
      language: 'en',
      audioMs: 300,
      elapsedMs: 5,
    };
    expect(toSRT(result)).toBe(toSRT(segments));
  });

  test('writes WebVTT with a header and dots in the times', () => {
    const vtt = toVTT([
      { text: 'Hi.', startMs: 0, endMs: 300, words: words('Hi.', 0) },
    ]);
    expect(vtt).toBe('WEBVTT\n\n00:00:00.000 --> 00:00:00.300\nHi.\n');
  });

  test('splits a long segment at word boundaries and keeps every word', () => {
    const text =
      'This sentence is much too long to show as one subtitle, so it is cut into several shorter ones.';
    const srt = toSRT([{ text, words: words(text, 1000) }], { maxChars: 30 });
    const lines = srt.split('\n').filter((l) => l && !/^\d+$|-->/.test(l));
    expect(lines.length).toBeGreaterThan(2);
    lines.forEach((line) => expect(line.length).toBeLessThanOrEqual(30));
    expect(lines.join(' ')).toBe(text);
  });

  test('splits by time as well', () => {
    const text = 'one two three four';
    const srt = toSRT([{ text, words: words(text, 0, 1000, 1000) }], {
      maxDurationMs: 3000,
    });
    expect(srt).toContain('1\n00:00:00,000 --> 00:00:03,000\none two\n');
    expect(srt).toContain('2\n00:00:04,000 --> 00:00:07,000\nthree four\n');
  });

  test('keeps text written without spaces as it is', () => {
    const text = '这并不是告别，这是新篇章的开始。';
    const chars = [...text]
      .filter((c) => !'，。'.includes(c))
      .map((c, i) => ({ text: c, startMs: i * 200, endMs: i * 200 + 150 }));
    const srt = toSRT([{ text, words: chars }], { maxChars: 8 });
    const lines = srt.split('\n').filter((l) => l && !/^\d+$|-->/.test(l));
    expect(lines.join('')).toBe(text);
    expect(lines.length).toBeGreaterThan(1);
  });

  test('uses the final events of a recording, which have no start and end', () => {
    const event = {
      id: 1,
      text: 'Live words.',
      isFinal: true,
      audioMs: 900,
      latencyMs: 40,
      language: 'en',
      words: words('Live words.', 12_000),
    };
    expect(toSRT([event])).toBe(
      '1\n00:00:12,000 --> 00:00:12,700\nLive words.\n'
    );
  });

  test('a segment without words is one subtitle; without times it is left out', () => {
    expect(toSRT([{ text: 'No words.', startMs: 1000, endMs: 2000 }])).toBe(
      '1\n00:00:01,000 --> 00:00:02,000\nNo words.\n'
    );
    expect(toSRT([{ text: 'Nothing to place it with' }])).toBe('');
    expect(toSRT([])).toBe('');
    expect(toVTT([])).toBe('WEBVTT\n\n');
  });

  test('splits a long sentence evenly, at a comma, and leaves no word alone', () => {
    const text =
      'Mr. Quilter is the apostle of the middle classes, and we are glad to welcome his gospel.';
    const srt = toSRT([{ text, words: words(text, 0) }]);
    const lines = srt.split('\n').filter((line) => /[a-z]/.test(line));
    expect(lines).toEqual([
      'Mr. Quilter is the apostle of the middle classes,',
      'and we are glad to welcome his gospel.',
    ]);
  });

  test('never lets a subtitle run into the next one', () => {
    const srt = toSRT([
      { text: 'First.', startMs: 0, endMs: 2500 },
      { text: 'Second.', startMs: 2000, endMs: 3000 },
    ]);
    expect(srt).toContain('00:00:00,000 --> 00:00:02,000\nFirst.');
  });
});

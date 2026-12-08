// Drives the real Game through its scoring path with synthetic singers.
// No browser, no canvas: Game.update() touches no DOM, which is the point.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseChart } from '../src/parser';
import { DETECTION_BEAT_OFFSET, Game, MAX_SONG_SCORE, noteName, ratingFor } from '../src/game';
import type { Scorer } from '../src/game';
import type { Chart, Difficulty, Note, PitchSource, Playback, SongResult } from '../src/types';

const LIBRARY = process.env.SONGS ?? join(homedir(), 'songs');
// The charts these tests drive. Dropped when they are not on this machine, so
// everything below that builds its own chart still runs for somebody who has
// cloned this and has no library — the same bargain tests/library.test.ts
// makes. `describe.each([])` registers nothing, which is what keeps the chart
// loading in each block from running at all.
const SONGS = ['ABBA - Dancing Queen', 'Nirvana - Smells Like Teen Spirit']
  .filter((folder) => existsSync(join(LIBRARY, folder)));

function chartText(folder: string): string {
  const dir = join(LIBRARY, folder);
  const txt = readdirSync(dir).find((file) => file.toLowerCase().endsWith('.txt'));
  if (!txt) throw new Error(`no .txt in ${dir}`);
  return readFileSync(join(dir, txt), 'utf8');
}

function loadChart(folder: string): Chart {
  return parseChart(chartText(folder));
}

/** A Playback stub the test advances by hand. */
function fakeAudio(length = Number.NaN): Playback & { currentTime: number } {
  return {
    currentTime: 0,
    // A track length, where a test cares: `Game.songEnd` falls back to the
    // chart when this is not a number, which is what most of these want.
    duration: length,
    paused: false,
    ended: false,
    play: async () => {},
    pause: () => {},
  };
}

interface Harness {
  game: Game;
  audio: Playback & { currentTime: number };
  /** Run the clock up to `until`, as frames would. */
  advanceTo(until: number, stepSeconds?: number): void;
}

/** One synthetic voice: the pitch class it is singing at a given moment. */
type Singer = (time: number) => number;

/** A game with one microphone per singer, all on the one song. */
function harnessFor(
  chart: Chart,
  singers: Singer[],
  difficulty: Difficulty = 1,
  maxCatchupBeats?: number,
): Harness {
  const audio = fakeAudio();
  const game = new Game({
    canvas: null,
    chart,
    audio,
    video: null,
    mics: singers.map((singer) => ({ currentTone: () => singer(audio.currentTime) })),
    settings: { micDelay: 0, difficulty },
    onFinish: () => {},
    ...(maxCatchupBeats === undefined ? {} : { maxCatchupBeats }),
  });
  return {
    game,
    audio,
    advanceTo(until, stepSeconds) {
      const step = stepSeconds ?? chart.beatDuration;
      for (let t = audio.currentTime; t <= until; t += step) {
        audio.currentTime = t;
        game.update(t);
      }
    },
  };
}

function harness(
  chart: Chart,
  singer: Singer,
  difficulty: Difficulty = 1,
  maxCatchupBeats?: number,
): Harness {
  return harnessFor(chart, [singer], difficulty, maxCatchupBeats);
}

function run(
  chart: Chart,
  singer: (time: number) => number,
  difficulty: Difficulty = 1,
  stepSeconds?: number,
  maxCatchupBeats?: number,
): Game {
  const h = harness(chart, singer, difficulty, maxCatchupBeats);
  h.advanceTo(chart.duration + 0.5, stepSeconds);
  h.game.settleRemainingLines();
  return h.game;
}

/**
 * Always sings the pitch class of whichever note is currently due.
 *
 * It reads the same detection beat the scorer does, half a beat behind the
 * lyric beat (UltraStar's MidBeatD). Using the lyric beat here would make the
 * singer disagree with the scorer at every note boundary, which measures the
 * offset rather than the scoring arithmetic these tests are about.
 */
function perfectSinger(chart: Chart): (time: number) => number {
  const notes = chart.lines.flatMap((line) => line.notes);
  let i = 0;
  return (time) => {
    const beat = Math.floor(DETECTION_BEAT_OFFSET + chart.beatOf(time));
    // The clock can move backwards when a line is rewound.
    if (i >= notes.length || (notes[i] as Note).beat > beat) i = 0;
    let note = notes[i];
    while (note && note.beat + note.duration <= beat) {
      i += 1;
      note = notes[i];
    }
    if (!note || note.beat > beat) return -1;
    return ((note.tone % 12) + 12) % 12;
  };
}

function offBy(chart: Chart, semitones: number): (time: number) => number {
  const perfect = perfectSinger(chart);
  return (time) => {
    const tone = perfect(time);
    return tone < 0 ? -1 : (tone + semitones + 12) % 12;
  };
}

describe.each(SONGS)('%s', (folder) => {
  const chart = loadChart(folder);

  it('a perfect singer scores exactly 10000', () => {
    const game = run(chart, perfectSinger(chart));
    const result = game.result();
    expect(result.total).toBe(10_000);
    expect(result.notes).toBeGreaterThan(0);
    expect(result.golden).toBeGreaterThan(0);
    expect(result.lineBonus).toBe(1_000);
  });

  it('does not credit whole seconds of beats to one pitch sample', () => {
    // requestAnimationFrame stops in a background tab while the audio clock
    // runs on. Catching up by scoring every missed beat against the single
    // pitch sample taken on return hands out points for a stretch nobody sang,
    // so the catch-up is bounded. One-second frames, same singer, cap off vs on:
    const unbounded = run(chart, perfectSinger(chart), 1, 1.0, Infinity);
    const bounded = run(chart, perfectSinger(chart), 1, 1.0);
    expect(bounded.total).toBeLessThan(unbounded.total);
    expect(bounded.total).toBeGreaterThan(0);
  });

  it('shows a breakdown that adds up to the total', () => {
    // The three figures on the result card are rounded in three different
    // ways; they have to be rounded once, together, or they do not sum.
    for (const difficulty of [0, 1, 2] as Difficulty[]) {
      for (const semitones of [0, 1, 2]) {
        const result = run(chart, offBy(chart, semitones), difficulty).result();
        expect(result.notes + result.golden + result.lineBonus).toBe(result.total);
        for (const part of [result.notes, result.golden, result.lineBonus]) {
          expect(part % 10).toBe(0);
        }
      }
    }
  });

  it('silence scores 0', () => {
    expect(run(chart, () => -1).total).toBe(0);
  });

  it('folds octaves, so chart tones outside 0..11 still match', () => {
    // These charts carry tones well outside one octave.
    expect(chart.minTone < 0 || chart.maxTone > 11).toBe(true);
    expect(run(chart, perfectSinger(chart)).total).toBe(10_000);
  });

  it.each([
    { semitones: 1, difficulty: 0 as Difficulty, expected: 10_000 },
    { semitones: 1, difficulty: 1 as Difficulty, expected: 10_000 },
    { semitones: 1, difficulty: 2 as Difficulty, expected: 0 },
    { semitones: 2, difficulty: 0 as Difficulty, expected: 10_000 },
    { semitones: 2, difficulty: 1 as Difficulty, expected: 0 },
  ])('$semitones semitones off at difficulty $difficulty scores $expected',
    ({ semitones, difficulty, expected }) => {
      expect(run(chart, offBy(chart, semitones), difficulty).total).toBe(expected);
    });
});

describe.each(SONGS)('seeking in %s', (folder) => {
  const chart = loadChart(folder);
  const line = (i: number) => chart.lines[i] as (typeof chart.lines)[number];

  /** Where a line is entered from: up to 2 s of run-up, but never inside the
   *  line before it. */
  const entryOf = (i: number): number => {
    const previousEnd = i > 0 ? line(i - 1).end : 0;
    return line(i).start - Math.min(2, Math.max(0, line(i).start - previousEnd));
  };

  it('skips the intro to just before the first line', () => {
    const h = harness(chart, perfectSinger(chart));
    h.advanceTo(0.5);
    expect(h.game.skipGap()).toBe(true);
    expect(h.audio.currentTime).toBeCloseTo(entryOf(0), 6);
    expect(h.audio.currentTime).toBeLessThan(line(0).start);
  });

  it('will not skip while a line is being sung', () => {
    const h = harness(chart, perfectSinger(chart));
    h.advanceTo(line(0).start + 0.1);
    expect(h.game.skipGap()).toBe(false);
  });

  it('rewinds to the entry of the line just sung, not into the one before', () => {
    const h = harness(chart, perfectSinger(chart));
    h.advanceTo(line(1).end + 0.2);
    h.game.rewind();
    expect(h.audio.currentTime).toBeCloseTo(entryOf(1), 6);
    expect(h.audio.currentTime).toBeGreaterThanOrEqual(line(0).end);
  });

  it('steps back another line when pressed again', () => {
    const h = harness(chart, perfectSinger(chart));
    h.advanceTo(line(2).end + 0.2);
    h.game.rewind();
    h.game.rewind();
    expect(h.audio.currentTime).toBeCloseTo(entryOf(1), 6);
  });

  it('does not pay twice for a line that is sung again', () => {
    const straight = harness(chart, perfectSinger(chart));
    straight.advanceTo(line(1).end + 0.2);
    const expected = straight.game.result();

    const replayed = harness(chart, perfectSinger(chart));
    replayed.advanceTo(line(1).end + 0.2);
    replayed.game.rewind();                  // back to the second line
    expect(replayed.game.total).toBeLessThan(expected.total); // its points went back
    replayed.advanceTo(line(1).end + 0.2);   // and sing it again, perfectly
    expect(replayed.game.result()).toEqual(expected);
  });

  it('jumps a minute at a time, staying inside the song', () => {
    const h = harness(chart, perfectSinger(chart));
    h.advanceTo(30);
    const from = h.audio.currentTime;          // the harness lands on a frame
    h.game.jump(60);
    expect(h.audio.currentTime).toBeCloseTo(from + 60, 6);
    h.game.jump(-60);
    expect(h.audio.currentTime).toBeCloseTo(from, 6);
    h.game.jump(-60);                                  // past the start
    expect(h.audio.currentTime).toBe(Math.max(chart.start, 0));
    h.game.jump(60 * 60);                              // past the end
    // The end of the *song*, which is the end of the track — the outro is part
    // of it. This harness has no track, so `songEnd` falls back to a moment
    // past the last word; either way it is never the last word itself.
    expect(h.audio.currentTime).toBe(h.game.songEnd());
    expect(h.game.songEnd()).toBeGreaterThan(chart.duration);
  });

  it('rewinding from the first line returns to the top', () => {
    const h = harness(chart, perfectSinger(chart));
    h.advanceTo(0.5);
    h.game.skipGap();
    h.game.rewind();
    expect(h.audio.currentTime).toBe(Math.max(chart.start, 0));
  });
});

describe.each(SONGS)('the staff in %s', (folder) => {
  const chart = loadChart(folder);

  it('never replaces a line while it is still being sung', () => {
    // The bug this guards: a 2 s run-up on the next line starts before the
    // current one ends whenever the gap between them is shorter than that —
    // which in a busy song is almost every line. The staff would jump away
    // mid-line and take the singer's own trail with it.
    const h = harness(chart, () => -1);
    for (let i = 1; i < chart.lines.length; i++) {
      const previous = chart.lines[i - 1] as (typeof chart.lines)[number];
      const shown = h.game.displayedLineIndex(previous.end - 0.001);
      expect(shown, `line ${i} showed while line ${i - 1} was still running`)
        .toBeLessThanOrEqual(i - 1);
    }
  });

  it('still shows each line before its first note arrives', () => {
    const h = harness(chart, () => -1);
    for (let i = 0; i < chart.lines.length; i++) {
      const line = chart.lines[i] as (typeof chart.lines)[number];
      expect(h.game.displayedLineIndex(line.start), `line ${i} was late`).toBe(i);
    }
  });
});

describe.each(SONGS)('tuning the gap of %s', (folder) => {
  const text = chartText(folder);
  const chart = parseChart(text);

  it('shifts every time in the chart by the offset, and nothing else', () => {
    const later = parseChart(text, 250);
    expect(later.gap).toBeCloseTo(chart.gap + 0.25, 9);
    expect(later.gapOffset).toBe(250);
    expect(later.lines.length).toBe(chart.lines.length);
    expect(later.scoreValue).toBe(chart.scoreValue);
    for (let i = 0; i < chart.lines.length; i++) {
      const a = chart.lines[i] as (typeof chart.lines)[number];
      const b = later.lines[i] as (typeof later.lines)[number];
      expect(b.start - a.start).toBeCloseTo(0.25, 9);
      expect(b.end - a.end).toBeCloseTo(0.25, 9);
      expect(b.startBeat).toBe(a.startBeat);   // beats are untouched
    }
    expect(later.beatOf(chart.timeOf(100) + 0.25)).toBeCloseTo(100, 9);
  });

  it('a tap yields the offset that lands the shown line on the tap', () => {
    const h = harness(chart, () => -1);
    const second = chart.lines[1] as (typeof chart.lines)[number];
    const heardAt = second.start + 0.18;   // the chart is 180 ms early

    // The staff is showing that line at that moment, so the tap is unambiguous
    // even though the next syllable is only a few hundred ms away.
    const target = h.game.displayedLineStart(heardAt);
    expect(target).toBeCloseTo(second.start, 9);
    const offset = (heardAt - (target as number)) * 1000;
    expect(offset).toBeCloseTo(180, 6);

    const tuned = parseChart(text, offset);
    expect(tuned.lines[1]?.start).toBeCloseTo(heardAt, 9);
  });

  it('tapping is not fooled by syllables that sit close together', () => {
    // The failure this guards: aligning to the nearest NOTE snaps to the wrong
    // syllable once the error passes half the gap between syllables, which in
    // a quick song is under 200 ms.
    const h = harness(chart, () => -1);
    const second = chart.lines[1] as (typeof chart.lines)[number];
    const notes = second.notes;
    const spacing = (notes[1] as Note).beat - (notes[0] as Note).beat;
    expect(spacing * chart.beatDuration).toBeLessThan(0.6);   // they really are close

    const heardAt = second.start + 0.18;
    expect(h.game.displayedLineStart(heardAt)).toBeCloseTo(second.start, 9);
  });

  it('retunes mid-song without moving the audio, and drops the stale score', () => {
    const h = harness(chart, perfectSinger(chart));
    h.advanceTo((chart.lines[1] as (typeof chart.lines)[number]).end + 0.2);
    expect(h.game.total).toBeGreaterThan(0);
    const playhead = h.audio.currentTime;

    h.game.retune(parseChart(text, 120));
    expect(h.audio.currentTime).toBe(playhead);   // the song keeps playing
    expect(h.game.total).toBe(0);                 // judged against the old gap
  });
});

describe.each(SONGS)('rating mid-song in %s', (folder) => {
  const chart = loadChart(folder);

  it('calls a flawless singer a star from early on, not tone deaf', () => {
    // The complaint this fixes: a running total judged against whole-song
    // thresholds reads "Tone Deaf" for most of a perfect run.
    const h = harness(chart, perfectSinger(chart));
    const third = chart.lines[Math.floor(chart.lines.length / 3)] as (typeof chart.lines)[number];
    h.advanceTo(third.end + 0.2);

    expect(h.game.total).toBeLessThan(MAX_SONG_SCORE / 2);   // only part sung
    expect(h.game.pace).toBeGreaterThan(9800);               // but sung perfectly
    expect(h.game.result().rating).toBe('Ultrastar');
  });

  it('still calls a silent singer tone deaf', () => {
    const h = harness(chart, () => -1);
    const third = chart.lines[Math.floor(chart.lines.length / 3)] as (typeof chart.lines)[number];
    h.advanceTo(third.end + 0.2);
    expect(h.game.pace).toBe(0);
    expect(h.game.result().rating).toBe('Tone Deaf');
  });

  it('is unchanged once the whole song has been sung', () => {
    const h = harness(chart, perfectSinger(chart));
    h.advanceTo(chart.duration + 1);
    // At the end everything has been on offer, so pace and total agree and the
    // final rating is exactly what it always was.
    expect(h.game.pace).toBeCloseTo(h.game.total, 6);
    expect(h.game.result().rating).toBe(ratingFor(h.game.total));
  });

  it('tracks a run that starts badly and improves', () => {
    const half = Math.floor(chart.lines.length / 2);
    const turn = (chart.lines[half] as (typeof chart.lines)[number]).start;
    const good = perfectSinger(chart);
    const h = harness(chart, (time: number) => (time < turn ? -1 : good(time)));
    h.advanceTo(turn - 0.1);
    const early = h.game.pace;
    h.advanceTo(chart.duration + 1);
    expect(early).toBe(0);
    expect(h.game.pace).toBeGreaterThan(early);
  });
});

describe.each(SONGS)('two singers in %s', (folder) => {
  const chart = loadChart(folder);
  const line = (i: number) => chart.lines[i] as (typeof chart.lines)[number];
  const scorerOf = (game: Game, player: number) => game.singers[player] as Scorer;
  const bothPerfect = (): Singer[] => [perfectSinger(chart), perfectSinger(chart)];

  /** Sing the whole song with everyone's scores settled, as the engine does. */
  const singThrough = (singers: Singer[], difficulty: Difficulty = 1): Harness => {
    const h = harnessFor(chart, singers, difficulty);
    h.advanceTo(chart.duration + 0.5);
    h.game.settleRemainingLines();
    return h;
  };

  it('scores each voice on its own', () => {
    const h = singThrough([perfectSinger(chart), () => -1]);
    const [first, second] = h.game.results() as [SongResult, SongResult];
    expect(h.game.players).toBe(2);
    expect(first.total).toBe(10_000);
    expect(second.total).toBe(0);
  });

  it('judges a voice the same whether it sings alone or beside another', () => {
    // The whole risk of holding the scorers in one object: one singer's
    // cursors, snapshots or trail leaking into the next one's score.
    const alone = run(chart, perfectSinger(chart)).result();
    const together = singThrough([perfectSinger(chart), offBy(chart, 2)]);
    expect(scorerOf(together.game, 0).result()).toEqual(alone);
    expect(scorerOf(together.game, 1).total).toBe(0);   // 2 semitones out, medium
  });

  it('still answers as player 1 for the single-player callers', () => {
    const h = singThrough([perfectSinger(chart), () => -1]);
    expect(h.game.total).toBe(scorerOf(h.game, 0).total);
    expect(h.game.pace).toBe(scorerOf(h.game, 0).pace);
    expect(h.game.result()).toEqual(scorerOf(h.game, 0).result());
    expect(h.game.results()).toHaveLength(2);
  });

  it('gives every singer their points back on a rewind', () => {
    const straight = harnessFor(chart, bothPerfect());
    straight.advanceTo(line(1).end + 0.2);
    const expected = straight.game.results();

    const replayed = harnessFor(chart, bothPerfect());
    replayed.advanceTo(line(1).end + 0.2);
    replayed.game.rewind();                      // back to the second line
    replayed.game.singers.forEach((scorer, player) => {
      expect(scorer.total, `player ${player + 1} kept the rewound line's points`)
        .toBeLessThan((expected[player] as SongResult).total);
    });
    replayed.advanceTo(line(1).end + 0.2);       // and both sing it again
    expect(replayed.game.results()).toEqual(expected);
  });

  it('skips a gap for everyone at once', () => {
    // If a seek resynced only player 1, player 2 would come back with their
    // cursors still in the intro and catch up under the catch-up bound, which
    // scores a different song. Two identical singers must stay identical
    // across a skip.
    const h = harnessFor(chart, bothPerfect());
    h.advanceTo(0.5);
    expect(h.game.skipGap()).toBe(true);
    h.advanceTo(line(0).end + 0.2);
    const [first, second] = h.game.results() as [SongResult, SongResult];
    expect(second).toEqual(first);
    expect(first.total).toBeGreaterThan(0);
    expect(scorerOf(h.game, 1).pace).toBe(scorerOf(h.game, 0).pace);
  });

  it('drops every score when the chart is retuned underneath them', () => {
    const h = harnessFor(chart, bothPerfect());
    h.advanceTo(line(1).end + 0.2);
    for (const scorer of h.game.singers) expect(scorer.total).toBeGreaterThan(0);
    const playhead = h.audio.currentTime;

    h.game.retune(parseChart(chartText(folder), 120));
    expect(h.audio.currentTime).toBe(playhead);
    for (const scorer of h.game.singers) expect(scorer.total).toBe(0);
  });

  it('swaps one singer\'s microphone and leaves the other singing', () => {
    const h = harnessFor(chart, bothPerfect());
    h.advanceTo(line(1).end + 0.2);
    const before = h.game.results() as [SongResult, SongResult];
    expect(before[1].total).toBeGreaterThan(0);

    h.game.setMic(null, 1);                      // player 2's mic unplugged
    expect(scorerOf(h.game, 1).mic).toBe(null);
    h.advanceTo(line(3).end + 0.2);
    const after = h.game.results() as [SongResult, SongResult];
    expect(after[0].total).toBeGreaterThan(before[0].total);
    expect(after[1].notes + after[1].golden).toBe(before[1].notes + before[1].golden);
  });
});

describe.each(SONGS)('joining and leaving %s mid-song', (folder) => {
  const chart = loadChart(folder);
  const line = (i: number) => chart.lines[i] as (typeof chart.lines)[number];
  const scorerOf = (game: Game, player: number) => game.singers[player] as Scorer;
  const half = () => line(Math.floor(chart.lines.length / 2)).start;

  /** A singer the test can hand to a game already in progress. */
  const liveSinger = (h: Harness, singer: Singer) => ({
    currentTone: () => singer(h.audio.currentTime),
  });

  it('judges a late joiner on the part they sang, not on the part they missed', () => {
    const h = harnessFor(chart, [perfectSinger(chart)]);
    h.advanceTo(half());
    h.game.addSinger(liveSinger(h, perfectSinger(chart)), 'Dad');
    h.advanceTo(chart.duration + 0.5);
    h.game.settleRemainingLines();

    const joiner = scorerOf(h.game, 1);
    // They cannot have scored what they were not there for...
    expect(joiner.total).toBeLessThan(MAX_SONG_SCORE / 2 + 1_000);
    expect(joiner.total).toBeGreaterThan(0);
    // ...but they sang their half perfectly, and the rating must say so.
    expect(joiner.pace).toBeGreaterThan(9_800);
    expect(joiner.result().rating).toBe('Ultrastar');
  });

  it('still calls a late joiner who says nothing tone deaf', () => {
    const h = harnessFor(chart, [perfectSinger(chart)]);
    h.advanceTo(half());
    h.game.addSinger({ currentTone: () => -1 });
    h.advanceTo(chart.duration + 0.5);
    h.game.settleRemainingLines();
    expect(scorerOf(h.game, 1).pace).toBe(0);
    expect(scorerOf(h.game, 1).result().rating).toBe('Tone Deaf');
  });

  it('leaves the singer who was already there untouched', () => {
    const alone = run(chart, perfectSinger(chart)).result();
    const h = harnessFor(chart, [perfectSinger(chart)]);
    h.advanceTo(half());
    h.game.addSinger(liveSinger(h, offBy(chart, 2)));
    h.advanceTo(chart.duration + 0.5);
    h.game.settleRemainingLines();
    expect(scorerOf(h.game, 0).result()).toEqual(alone);
  });

  it('takes a quitter off the result entirely', () => {
    const h = harnessFor(chart, [perfectSinger(chart), () => -1]);
    h.advanceTo(line(1).end + 0.2);
    expect(h.game.results()).toHaveLength(2);

    expect(h.game.removeSinger(1)).toBe(true);
    const kept = h.game.results();
    expect(kept).toHaveLength(1);
    expect(h.game.players).toBe(1);

    // The remaining singer carries on as if nobody had been there.
    h.advanceTo(chart.duration + 0.5);
    h.game.settleRemainingLines();
    expect(h.game.result().total).toBe(10_000);
  });

  it('never removes the last singer', () => {
    const h = harnessFor(chart, [perfectSinger(chart)]);
    h.advanceTo(line(1).end + 0.2);
    expect(h.game.removeSinger(0)).toBe(false);
    expect(h.game.removeSinger(5)).toBe(false);
    expect(h.game.players).toBe(1);
  });

  it('scores a joiner who arrives before the first line like anyone else', () => {
    // Joining during the intro is not "joining late": there is nothing behind
    // them, so they must be judged exactly as if they had been there all along.
    const h = harnessFor(chart, [() => -1]);
    h.advanceTo(0.5);
    h.game.addSinger(liveSinger(h, perfectSinger(chart)));
    h.advanceTo(chart.duration + 0.5);
    h.game.settleRemainingLines();
    expect(scorerOf(h.game, 1).total).toBe(10_000);
  });
});

describe('the line bonus', () => {
  // One scorable line: a 10-beat normal note and a 10-beat golden note, so the
  // line is worth 10*1 + 10*2 = 30 and the whole bonus rides on this one line.
  const chart = parseChart([
    '#TITLE:Bonus', '#BPM:60', '#GAP:0',
    ': 0 10 0 a ',
    '* 10 10 5 b ',
    '- 25',
    'E',
  ].join('\n'));

  it('is worth more for the golden note than the normal one', () => {
    // Counting beats would score both of these 10/20 = 500. Weighing points,
    // as UltraStar does, the golden half of the line is worth twice as much.
    const normalOnly = run(chart, () => 0).result();
    const goldenOnly = run(chart, () => 5).result();
    expect(normalOnly.lineBonus).toBe(330);
    expect(goldenOnly.lineBonus).toBe(660);
  });

  it('is the full 1000 only for a line sung right through', () => {
    expect(run(chart, perfectSinger(chart)).result().lineBonus).toBe(1_000);
    expect(run(chart, () => -1).result().lineBonus).toBe(0);
  });
});

describe('ratings', () => {
  it.each([
    [0, 'Tone Deaf'], [2000, 'Tone Deaf'], [2001, 'Amateur'], [6000, 'Wannabe'],
    [8000, 'Rising Star'], [9000, 'Hit Artist'], [9800, 'Superstar'], [10_000, 'Ultrastar'],
  ])('%i is %s', (score, name) => {
    expect(ratingFor(score)).toBe(name);
  });
});

describe('naming the note being sung', () => {
  it('names the ends and the middle of the detector range', () => {
    expect(noteName(0)).toBe('C2');     // lowest halftone the worklet looks for
    expect(noteName(21)).toBe('A3');    // 220 Hz
    expect(noteName(33)).toBe('A4');    // 440 Hz, the worklet's anchor
    expect(noteName(48)).toBe('C6');    // highest
  });

  it('agrees with the frequency the detector actually matched', () => {
    // The worklet picks halftone i by its period for 440 * 2^((i-33)/12).
    // Converting the name back to a pitch must land on that same frequency,
    // or the label would be a plausible-looking lie.
    const semitone = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 } as Record<string, number>;
    for (let i = 0; i <= 48; i++) {
      const name = noteName(i);
      const letter = name[0] as string;
      const sharp = name.includes('\u266f');
      const octave = Number(name.slice(sharp ? 2 : 1));
      const midi = (octave + 1) * 12 + (semitone[letter] as number) + (sharp ? 1 : 0);
      const fromName = 440 * 2 ** ((midi - 69) / 12);
      const fromDetector = 440 * 2 ** ((i - 33) / 12);
      expect(fromName).toBeCloseTo(fromDetector, 6);
    }
  });
});

describe('one staff per singer', () => {
  const chart = parseChart(['#TITLE:Two', '#BPM:60', '#GAP:0', ': 0 10 0 a ', '- 25', 'E'].join('\n'));
  const W = 1600;
  const H = 900;

  const gameWithSingers = (count: number): Game => new Game({
    canvas: null,
    chart,
    audio: fakeAudio(),
    video: null,
    mics: Array.from({ length: count }, () => ({ currentTone: () => -1 })),
    settings: { micDelay: 0, difficulty: 1 },
    onFinish: () => {},
  });

  it('leaves a solo singer the staff they have always had', () => {
    const [only, ...rest] = gameWithSingers(1).staffRects(W, H);
    expect(rest).toHaveLength(0);
    expect(only).toEqual({ x: W * 0.06, y: H * 0.30, w: W * 0.88, h: H * 0.34 });
  });

  it('gives two singers a track each, stacked and not overlapping', () => {
    const [first, second] = gameWithSingers(2).staffRects(W, H);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    const top = first as { x: number; y: number; w: number; h: number };
    const bottom = second as typeof top;
    // The same width, so the two melodies line up beat for beat down the page.
    expect(bottom.x).toBe(top.x);
    expect(bottom.w).toBe(top.w);
    expect(top.h).toBeCloseTo(bottom.h, 9);
    // In order, with room between them for the lower one's name row.
    expect(bottom.y).toBeGreaterThan(top.y + top.h);
    expect(bottom.y - (top.y + top.h)).toBeGreaterThan(H * 0.03);
    // Clear of the header above and the lyrics below.
    expect(top.y).toBeGreaterThan(H * 0.1);
    expect(bottom.y + bottom.h).toBeLessThanOrEqual(H * 0.72);
  });

  it('splits the room evenly however many singers there are', () => {
    const rects = gameWithSingers(3).staffRects(W, H);
    expect(rects).toHaveLength(3);
    for (let i = 1; i < rects.length; i++) {
      const previous = rects[i - 1] as { y: number; h: number };
      const next = rects[i] as { y: number; h: number };
      expect(next.y).toBeGreaterThan(previous.y + previous.h);
      expect(next.h).toBeCloseTo(previous.h, 9);
    }
  });
});

describe('where a song ends', () => {
  // Two notes at 30 BPM, so a beat is 0.5 s and the last word ends at 10 s.
  // A real recording of this would run well past that: the outro is the thing
  // these tests are about.
  const lines = ['#TITLE:Outro', '#BPM:30', '#GAP:0', ': 0 10 0 a ', ': 10 10 0 b ', '- 25', 'E'];
  const chart = parseChart(lines.join('\n'));
  const TRACK = 184;

  /** A game on a track of a given length; NaN means "not known yet". */
  function gameOn(
    onChart: Chart,
    length: number,
    micDelay = 0,
  ): { game: Game; audio: Playback & { currentTime: number }; finishes: SongResult[][] } {
    const audio = fakeAudio(length);
    const finishes: SongResult[][] = [];
    const game = new Game({
      canvas: null,
      chart: onChart,
      audio,
      video: null,
      mics: [{ currentTone: () => -1 }],
      settings: { micDelay, difficulty: 1 },
      onFinish: (results) => finishes.push(results),
    });
    return { game, audio, finishes };
  }

  it('is the end of the track, not the end of the last word', () => {
    // The bug this guards: chart.duration is the last note, so the song used
    // to be over 1.5 s after the final syllable and every outro was cut off.
    expect(chart.duration).toBeCloseTo(10, 9);
    expect(gameOn(chart, TRACK).game.songEnd()).toBeCloseTo(TRACK, 9);
  });

  it('obeys #END, which is what the header is for', () => {
    const ends = parseChart([...lines.slice(0, 3), '#END:8000', ...lines.slice(3)].join('\n'));
    expect(gameOn(ends, TRACK).game.songEnd()).toBeCloseTo(8, 9);
  });

  it('falls back to the last word when the track length is unknown', () => {
    // Metadata not in yet, or a stream: a song that never ends would be worse.
    expect(gameOn(chart, Number.NaN).game.songEnd()).toBeCloseTo(11.5, 9);
    expect(gameOn(chart, Number.POSITIVE_INFINITY).game.songEnd()).toBeCloseTo(11.5, 9);
  });

  it('counts the singing as over only after the microphone delay', () => {
    const { game } = gameOn(chart, TRACK, 300);
    expect(game.pastLastLine(9.9)).toBe(false);
    expect(game.pastLastLine(10.2)).toBe(false);   // the mic is still catching up
    expect(game.pastLastLine(10.3)).toBe(true);
  });

  it('will not jump to the score while there is still singing to come', () => {
    const { game, audio, finishes } = gameOn(chart, TRACK);
    audio.currentTime = 6;
    expect(game.finishOutro()).toBe(false);
    expect(finishes).toHaveLength(0);
  });

  it('jumps to the score from the outro, with every line settled', () => {
    const { game, audio, finishes } = gameOn(chart, TRACK);
    audio.currentTime = 40;                        // deep in the outro
    expect(game.finishOutro()).toBe(true);
    expect(finishes).toHaveLength(1);
    // Nobody sang, so the score is zero — but it is a *settled* zero: the
    // lines were judged rather than left hanging.
    expect((finishes[0] as SongResult[])[0]?.total).toBe(0);
  });

  it('can seek into the outro', () => {
    // Clamping to the last note left > unable to move once the words had
    // finished, and jumping backwards if pressed.
    const { game, audio } = gameOn(chart, TRACK);
    audio.currentTime = 20;
    game.jump(60);
    expect(audio.currentTime).toBeCloseTo(80, 9);
    game.jump(600);
    expect(audio.currentTime).toBeCloseTo(TRACK, 9);
  });
});

describe('what the microphone hears when nobody is singing', () => {
  // One line of two notes at 30 BPM: a beat is 0.5 s, so the words run from
  // 0 s to 10 s and everything after that is instrumental.
  const chart = parseChart(['#TITLE:Leak', '#BPM:30', '#GAP:0', ': 0 10 0 a ', ': 10 10 0 b ', '- 25', 'E'].join('\n'));

  /** A microphone that is always picking up the same amount. */
  function micAt(volume: number): PitchSource {
    return { currentTone: () => -1, volume };
  }

  function gameWith(mics: PitchSource[]): { game: Game; audio: Playback & { currentTime: number } } {
    const audio = fakeAudio(200);
    const game = new Game({
      canvas: null,
      chart,
      audio,
      video: null,
      mics,
      settings: { micDelay: 0, difficulty: 1, threshold: 0.05 },
      onFinish: () => {},
    });
    return { game, audio };
  }

  /** Hold the clock at one moment for a number of frames. */
  function sit(game: Game, at: number, frames: number): void {
    for (let i = 0; i < frames; i += 1) game.update(at);
  }

  it('says nothing until it has heard enough', () => {
    const { game } = gameWith([micAt(0.2)]);
    sit(game, 40, 10);
    expect(game.heardWhileQuiet(0)).toBeNull();
  });

  it('averages the level through the instrumental stretches', () => {
    const { game } = gameWith([micAt(0.2)]);
    sit(game, 40, 120);
    expect(game.heardWhileQuiet(0)).toBeCloseTo(0.2, 9);
  });

  it('ignores the singing, which is what a microphone is meant to hear', () => {
    const { game } = gameWith([micAt(0.2)]);
    sit(game, 5, 300);                      // mid-line, and mid-word
    expect(game.heardWhileQuiet(0)).toBeNull();
  });

  it('leaves a second either side of a line alone', () => {
    // A held last note is not leakage: the line ends at 10 s.
    const { game } = gameWith([micAt(0.2)]);
    sit(game, 10.5, 200);
    expect(game.heardWhileQuiet(0)).toBeNull();
    sit(game, 11.5, 120);
    expect(game.heardWhileQuiet(0)).toBeCloseTo(0.2, 9);
  });

  it('keeps one singer\'s microphone apart from the other\'s', () => {
    const { game } = gameWith([micAt(0.3), micAt(0.02)]);
    sit(game, 40, 120);
    expect(game.heardWhileQuiet(0)).toBeCloseTo(0.3, 9);
    expect(game.heardWhileQuiet(1)).toBeCloseTo(0.02, 9);
  });

  it('starts again when the microphone is reopened', () => {
    // Toggling the echo canceller reopens the stream, and the old average
    // was measured with it set the other way.
    const { game } = gameWith([micAt(0.3)]);
    sit(game, 40, 120);
    expect(game.heardWhileQuiet(0)).toBeCloseTo(0.3, 9);
    game.setMic(micAt(0.05), 0);
    expect(game.heardWhileQuiet(0)).toBeNull();
    sit(game, 40, 120);
    expect(game.heardWhileQuiet(0)).toBeCloseTo(0.05, 9);
  });
});

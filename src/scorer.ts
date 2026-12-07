// One singer's scoring, independent of the clock, the media and the canvas.
//
// Scoring is UltraStar Deluxe's, from UNote.pas:
//   MAX_SONG_SCORE = 10000, of which MAX_SONG_LINE_BONUS = 1000
//   per hit beat: points += (maxSongPoints / scoreValue) * scoreFactor
//   factors: normal 1, golden 2, freestyle 0
//   the sung pitch class is folded into the target's octave before comparing
//   tolerance: 2 - difficulty semitones (easy 2, medium 1, hard 0)
//
// Nothing here touches the DOM, which is what lets the scoring run headless in
// tests — and what lets a `Game` hold one of these per singer: the chart, the
// clock and the drawing are shared, everything that is personal to a voice
// lives in a Scorer.

import type { Chart, ChartLine, Note, PitchSource, Settings, SongResult } from './types';

export const MAX_SONG_SCORE = 10_000;
const MAX_LINE_BONUS = 1_000;
// How many beats may be scored in one frame. requestAnimationFrame stops in a
// backgrounded tab while audio.currentTime keeps running, so without a bound
// the catch-up loop would score hundreds of beats against the single pitch
// sample taken on return. Skipped beats count as neither hits nor misses.
const MAX_CATCHUP_BEATS = 8;
// UltraStar offsets the *detection* beat by half a beat (UBeatTimer.pas:296,
// MidBeatD) while leaving the lyric beat alone. Without it, a pitch sample is
// credited to a beat half a beat late — 30 ms at BPM 250 but 75 ms at BPM 100,
// so it cannot be dialled out with one global microphone delay.
export const DETECTION_BEAT_OFFSET = -0.5;

/** Points that must have been on offer before a rating is worth showing. */
const MIN_JUDGED = 300;

const RATINGS: ReadonlyArray<readonly [number, string]> = [
  [2000, 'Tone Deaf'], [4000, 'Amateur'], [6000, 'Wannabe'],
  [8000, 'Rising Star'], [9000, 'Hit Artist'], [9800, 'Superstar'],
  [Infinity, 'Ultrastar'],
];

export function ratingFor(score: number): string {
  for (const [limit, name] of RATINGS) if (score <= limit) return name;
  return 'Ultrastar';
}

export interface PositionedNote extends Note {
  lineIndex: number;
}

/** One sample of what the singer is doing, recorded every frame. */
export interface TracePoint {
  /** Fractional detection beat. */
  beat: number;
  /** Pitch class 0..11, or null when nothing was heard. */
  tone: number | null;
  /** Halftone index over C2-C6, kept so the contour keeps its octave. */
  toneAbs: number | null;
}

export interface TrailPoint {
  beat: number;
  /** null when the singer was silent on this beat. */
  tone: number | null;
  hit: boolean;
}

/**
 * Everything the scoring carries forward, as it stood just before a line's
 * first beat. The settle pointer belongs here too: a line's bonus is awarded
 * after its last beat, which can land in the same frame as the next line's
 * first, so restoring points without it would discard a bonus already earned.
 */
interface ScoreSnapshot {
  score: number;
  scoreGolden: number;
  scoreLine: number;
  scoreAtLastLine: number;
  nextLineToSettle: number;
}

/**
 * A chart with the two things every scorer derives from it worked out once.
 * Two singers on one song read the same notes, so they are flattened once and
 * shared rather than per player.
 */
export interface PreparedChart {
  chart: Chart;
  notes: PositionedNote[];
  /** Lines that can be scored at all; the line bonus is divided by these. */
  scorableLines: number;
}

export function prepareChart(chart: Chart): PreparedChart {
  return {
    chart,
    notes: chart.lines.flatMap((line, lineIndex) =>
      line.notes.map((note) => ({ ...note, lineIndex }))),
    // Lines made only of freestyle notes cannot be scored, so they must not
    // dilute the line bonus; otherwise a flawless run could never reach 10000.
    scorableLines: Math.max(1, chart.lines.filter((l) => l.scoreValue > 0).length),
  };
}

export interface ScorerOptions {
  prepared: PreparedChart;
  mic: PitchSource | null;
  settings: Pick<Settings, 'difficulty'>;
  /** Override the catch-up bound. Exists so tests can disable it. */
  maxCatchupBeats?: number;
}

export class Scorer {
  private prepared: PreparedChart;
  private mic_: PitchSource | null;
  private readonly settings: Pick<Settings, 'difficulty'>;
  private readonly maxCatchupBeats: number;

  private noteCursor = 0;
  private lastBeat: number;
  /**
   * The first beat this singer is answerable for. -Infinity for someone who
   * was there from the start; for a singer who joined a song already playing,
   * the beat they joined on — so the song they missed is neither theirs to
   * lose nor counted against them.
   */
  private fromBeat = -Infinity;
  private nextLineToSettle = 0;
  private trail: TrailPoint[] = [];
  /** Continuous pitch, drawn as a line so the singer can see where they are
   *  even between notes and when far off the melody. */
  private trace: TracePoint[] = [];
  /** Running note+golden total as of the last settled line (USDX's ScoreLast). */
  private scoreAtLastLine = 0;
  /** Score as it stood just before each line's first beat was scored, so that
   *  rewinding to a line can undo exactly what that line earned. */
  private readonly snapshots = new Map<number, ScoreSnapshot>();
  private lineBeingScored = -1;
  private lastHit = 0;

  /** Points from normal notes, before rounding. */
  private score = 0;
  /** Points from golden notes, before rounding. */
  private scoreGolden = 0;
  /** Points from completed lines. */
  private scoreLine = 0;

  constructor(options: ScorerOptions) {
    this.prepared = options.prepared;
    this.mic_ = options.mic;
    this.settings = options.settings;
    this.maxCatchupBeats = options.maxCatchupBeats ?? MAX_CATCHUP_BEATS;
    this.lastBeat = startBeat(options.prepared.chart);
  }

  private get chart(): Chart {
    return this.prepared.chart;
  }

  private get notes(): PositionedNote[] {
    return this.prepared.notes;
  }

  /** The microphone this singer is being heard on. */
  get mic(): PitchSource | null {
    return this.mic_;
  }

  /** Swap the microphone without interrupting the song. */
  setMic(mic: PitchSource | null): void {
    this.mic_ = mic;
  }

  /** What was scored, beat by beat, for the drawing to show. */
  get trailPoints(): readonly TrailPoint[] {
    return this.trail;
  }

  /** The continuous pitch samples, for the drawing to show. */
  get tracePoints(): readonly TracePoint[] {
    return this.trace;
  }

  /** `performance.now()` of the last hit, so the score can flash green. */
  get lastHitAt(): number {
    return this.lastHit;
  }

  /**
   * The three displayed figures and their total, rounded once. Both the HUD and
   * the result card read this, so the breakdown always adds up to the total.
   */
  parts(): Omit<SongResult, 'rating'> {
    const notes = Math.round(this.score / 10) * 10;
    // One of the two is rounded against the other so a flawless run lands on
    // exactly 10000 rather than 10010 (see the comment in UNote.pas:625-640).
    const golden = notes < this.score
      ? Math.ceil(this.scoreGolden / 10) * 10
      : Math.floor(this.scoreGolden / 10) * 10;
    const lineBonus = Math.floor(Math.round(this.scoreLine) / 10) * 10;
    return {
      notes,
      golden,
      lineBonus,
      total: Math.min(MAX_SONG_SCORE, notes + golden + lineBonus),
    };
  }

  get total(): number {
    return this.parts().total;
  }

  /**
   * The most this singer could have scored by this point in the song: every
   * note beat already gone past, plus the line bonus of every line already
   * settled.
   *
   * The ratings are written for a finished song, so judging a running total
   * against them calls a flawless singer "Tone Deaf" until the last chorus.
   * Scoring against what has actually been sung fixes that, and costs nothing
   * at the end, where this reaches the full 10000 and the rating is unchanged.
   */
  maxScoreSoFar(): number {
    let consumed = 0;
    for (const note of this.notes) {
      if (note.factor === 0) continue;
      // Only the part of the note that fell inside this singer's time in the
      // song: from where they joined, to where the scoring has reached.
      const from = Math.max(note.beat, this.fromBeat);
      const until = Math.min(note.beat + note.duration, this.lastBeat + 1);
      const beatsPassed = until - from;
      if (beatsPassed > 0) consumed += beatsPassed * note.factor;
    }
    const notes = this.chart.scoreValue > 0
      ? ((MAX_SONG_SCORE - MAX_LINE_BONUS) / this.chart.scoreValue) * consumed
      : 0;

    let settled = 0;
    for (const line of this.chart.lines) {
      // A line that had already ended when they joined was never theirs. The
      // line they joined part way through is: they can earn part of its bonus,
      // and it is counted whole, which costs a late joiner a few points of
      // rating on exactly one line.
      if (line.scoreValue > 0 && line.endBeat <= this.lastBeat && line.endBeat > this.fromBeat) {
        settled += 1;
      }
    }
    return notes + (MAX_LINE_BONUS / this.prepared.scorableLines) * settled;
  }

  /** The score this run is on course for: what was earned, over what was on
   *  offer so far, expressed in full-song terms. */
  get pace(): number {
    const available = this.maxScoreSoFar();
    if (available <= 0) return 0;
    return Math.min(MAX_SONG_SCORE, (this.total / available) * MAX_SONG_SCORE);
  }

  result(): SongResult {
    return { ...this.parts(), rating: ratingFor(this.pace) };
  }

  /** The rating to show mid-song, or null while too little has been on offer
   *  for one to mean anything. */
  get ratingSoFar(): string | null {
    if (this.maxScoreSoFar() < MIN_JUDGED) return null;
    return ratingFor(this.pace);
  }

  /**
   * Score everything up to `singTime` — the clock already shifted back by the
   * microphone's delay, because the mic hears the singer later than the
   * speakers play the track.
   */
  advance(singTime: number): void {
    const beatNow = Math.floor(DETECTION_BEAT_OFFSET + this.chart.beatOf(singTime));
    const tone = this.mic_?.currentTone() ?? -1;

    // Sample the voice every frame, not just on scoreable beats: the guide
    // line has to be continuous to be any use.
    const exactBeat = DETECTION_BEAT_OFFSET + this.chart.beatOf(singTime);
    const previous = this.trace[this.trace.length - 1];
    if (!previous || exactBeat > previous.beat) {
      const abs = this.mic_?.currentToneAbs?.() ?? -1;
      this.trace.push({
        beat: exactBeat,
        tone: tone < 0 ? null : tone,
        toneAbs: abs < 0 ? null : abs,
      });
      if (this.trace.length > 6000) this.trace = this.trace.slice(3000);
    }

    if (beatNow - this.lastBeat > this.maxCatchupBeats) {
      this.lastBeat = beatNow - this.maxCatchupBeats;
    }
    while (this.lastBeat < beatNow) {
      this.lastBeat += 1;
      this.scoreBeat(this.lastBeat, tone);
    }
    this.settleLinesUpTo(beatNow);
  }

  /** The note covering this beat, if any. Beats only ever move forward. */
  private noteAtBeat(beat: number): PositionedNote | null {
    let note = this.notes[this.noteCursor];
    while (note && note.beat + note.duration <= beat) {
      this.noteCursor += 1;
      note = this.notes[this.noteCursor];
    }
    if (note && note.beat <= beat && beat < note.beat + note.duration) return note;
    return null;
  }

  private scoreBeat(beat: number, tone: number): void {
    const note = this.noteAtBeat(beat);
    if (!note || note.factor === 0) return;

    if (note.lineIndex !== this.lineBeingScored) {
      this.lineBeingScored = note.lineIndex;
      if (!this.snapshots.has(note.lineIndex)) {
        this.snapshots.set(note.lineIndex, {
          score: this.score,
          scoreGolden: this.scoreGolden,
          scoreLine: this.scoreLine,
          scoreAtLastLine: this.scoreAtLastLine,
          nextLineToSettle: this.nextLineToSettle,
        });
      }
    }

    if (tone < 0) {
      this.trail.push({ beat, tone: null, hit: false });
      return;
    }

    // Fold the sung pitch class into the target note's octave.
    let folded = tone;
    while (folded - note.tone > 6) folded -= 12;
    while (folded - note.tone < -6) folded += 12;

    const tolerance = 2 - this.settings.difficulty;
    const hit = Math.abs(note.tone - folded) <= tolerance;

    if (hit) {
      const points = ((MAX_SONG_SCORE - MAX_LINE_BONUS) / this.chart.scoreValue) * note.factor;
      if (note.type === '*' || note.type === 'G') this.scoreGolden += points;
      else this.score += points;
      this.lastHit = performance.now();
    }
    this.trail.push({ beat, tone: hit ? note.tone : folded, hit });
    if (this.trail.length > 4000) this.trail = this.trail.slice(2000);
  }

  /**
   * Award each finished line its share of the bonus, in proportion to the
   * points earned on it (UScreenSingController.pas:1723-1762). Weighing points
   * rather than counting beats is what makes a missed golden note cost double,
   * as it does in the note score. The "- 2" is UltraStar's small forgiveness so
   * the bonus does not demand literal perfection.
   */
  private settleLinesUpTo(beat: number): void {
    const lines = this.chart.lines;
    const maxNotePoints = MAX_SONG_SCORE - MAX_LINE_BONUS;
    let line = lines[this.nextLineToSettle];
    while (line && line.endBeat <= beat) {
      this.nextLineToSettle += 1;
      if (line.scoreValue > 0) {
        const earned = this.score + this.scoreGolden - this.scoreAtLastLine;
        const maxLineScore = maxNotePoints * (line.scoreValue / this.chart.scoreValue);
        const perfection = maxLineScore <= 2
          ? 1
          : Math.min(Math.max(earned / (maxLineScore - 2), 0), 1);
        this.scoreLine += (MAX_LINE_BONUS / this.prepared.scorableLines) * perfection;
      }
      this.scoreAtLastLine = this.score + this.scoreGolden;
      line = lines[this.nextLineToSettle];
    }
  }

  settleRemainingLines(): void {
    this.settleLinesUpTo(Infinity);
  }

  /**
   * Rebuild the scoring cursors for a clock reading `target`, without moving
   * the media: used both by seeking and by retuning a chart underneath a song
   * that is still playing.
   *
   * Rewinding restores the score as it stood before the line being returned
   * to, so a line replayed is not a line paid for twice.
   */
  resyncTo(target: number): void {
    const beat = Math.floor(DETECTION_BEAT_OFFSET + this.chart.beatOf(target));
    const lines = this.chart.lines;

    // Which line we are landing in front of, decided on the clock rather than
    // the detection beat: that beat is half a beat behind, so at a line's exact
    // end it still reads as inside that line.
    let landing = 0;
    while (landing < lines.length && (lines[landing] as ChartLine).end <= target) landing += 1;

    const snapshot = this.snapshots.get(landing);
    if (landing < this.nextLineToSettle && snapshot) {
      this.score = snapshot.score;
      this.scoreGolden = snapshot.scoreGolden;
      this.scoreLine = snapshot.scoreLine;
      this.scoreAtLastLine = snapshot.scoreAtLastLine;
      this.nextLineToSettle = snapshot.nextLineToSettle;
      for (const index of [...this.snapshots.keys()]) {
        if (index >= landing) this.snapshots.delete(index);
      }
    } else if (landing > this.nextLineToSettle) {
      // Seeking forward past lines nobody sang: they settle earning nothing.
      this.nextLineToSettle = landing;
      this.scoreAtLastLine = this.score + this.scoreGolden;
    }

    // Never re-score the tail of a line we are landing after, or its points
    // would be added a second time on top of the restored snapshot.
    const previousEnd = landing > 0 ? (lines[landing - 1] as ChartLine).endBeat : beat;
    const resumeBeat = Math.max(beat, previousEnd);

    this.lastBeat = resumeBeat - 1;
    this.lineBeingScored = -1;
    this.noteCursor = 0;
    while (this.noteCursor < this.notes.length
      && (this.notes[this.noteCursor] as PositionedNote).beat
        + (this.notes[this.noteCursor] as PositionedNote).duration <= resumeBeat) {
      this.noteCursor += 1;
    }
    this.trail = this.trail.filter((point) => point.beat < resumeBeat);
    this.trace = this.trace.filter((point) => point.beat < resumeBeat);
  }

  /**
   * Start scoring someone who has joined a song that is already playing.
   *
   * They are judged on what is left of the song: the lines already gone settle
   * earning nothing, and `maxScoreSoFar` stops counting what went past before
   * they arrived, so their rating is of the part they actually sang rather
   * than of a song they walked in on.
   */
  join(at: number): void {
    this.resyncTo(at);
    this.fromBeat = this.lastBeat + 1;
  }

  /**
   * Take up a chart whose gap has been nudged. The score is dropped: the beats
   * already judged were judged against a different alignment, so keeping them
   * would be meaningless. `at` is the clock the song is playing at.
   */
  retune(prepared: PreparedChart, at: number): void {
    this.prepared = prepared;
    this.score = 0;
    this.scoreGolden = 0;
    this.scoreLine = 0;
    this.scoreAtLastLine = 0;
    this.nextLineToSettle = 0;
    this.lineBeingScored = -1;
    this.snapshots.clear();
    this.trail = [];
    this.trace = [];
    this.resyncTo(at);
  }
}

/** The detection beat before the first one that can be scored. */
function startBeat(chart: Chart): number {
  return Math.floor(DETECTION_BEAT_OFFSET + chart.beatOf(Math.max(chart.start, 0))) - 1;
}

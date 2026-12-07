// Sing screen: clock, scoring and rendering.
//
// Scoring is UltraStar Deluxe's, from UNote.pas:
//   MAX_SONG_SCORE = 10000, of which MAX_SONG_LINE_BONUS = 1000
//   per hit beat: points += (maxSongPoints / scoreValue) * scoreFactor
//   factors: normal 1, golden 2, freestyle 0
//   the sung pitch class is folded into the target's octave before comparing
//   tolerance: 2 - difficulty semitones (easy 2, medium 1, hard 0)
//
// update() must stay free of DOM access: that is what lets the scoring run
// headless in tests. Only draw() touches the canvas.

import type {
  Chart, ChartLine, Note, Playback, PitchSource, Settings, SongResult,
} from './types';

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

/** The detector's halftone 0 is C2, which is MIDI 36. */
const LOWEST_MIDI = 36;
/** UltraStar writes note 0 as middle C, MIDI 60. */
const CHART_TONE_MIDI = 60;
const NOTE_NAMES = ['C', 'C\u266f', 'D', 'D\u266f', 'E', 'F', 'F\u266f', 'G', 'G\u266f', 'A', 'A\u266f', 'B'];

/** "A3" and the like, from the detector's halftone index. */
export function noteName(toneAbs: number): string {
  const midi = toneAbs + LOWEST_MIDI;
  return `${NOTE_NAMES[midi % 12] ?? '?'}${Math.floor(midi / 12) - 1}`;
}

/** Points that must have been on offer before a rating is worth showing. */
const MIN_JUDGED = 300;

/** How many seconds of free singing to show while nothing is being sung. */
const FREE_WINDOW = 6;
// Land this far before the first note of a line, so the countdown dots show.
const LEAD_IN = 2;
// Only offer to skip a gap at least this long: anything shorter is musical.
const MIN_SKIPPABLE_GAP = 4;

const RATINGS: ReadonlyArray<readonly [number, string]> = [
  [2000, 'Tone Deaf'], [4000, 'Amateur'], [6000, 'Wannabe'],
  [8000, 'Rising Star'], [9000, 'Hit Artist'], [9800, 'Superstar'],
  [Infinity, 'Ultrastar'],
];

export function ratingFor(score: number): string {
  for (const [limit, name] of RATINGS) if (score <= limit) return name;
  return 'Ultrastar';
}

interface PositionedNote extends Note {
  lineIndex: number;
}

/** One sample of what the singer is doing, recorded every frame. */
interface TracePoint {
  /** Fractional detection beat. */
  beat: number;
  /** Pitch class 0..11, or null when nothing was heard. */
  tone: number | null;
  /** Halftone index over C2-C6, kept so the contour keeps its octave. */
  toneAbs: number | null;
}

interface TrailPoint {
  beat: number;
  /** null when the singer was silent on this beat. */
  tone: number | null;
  hit: boolean;
}

interface Syllable {
  text: string;
  beat: number;
  end: number;
}

export interface GameOptions {
  /** null runs the game headless: scoring only, nothing drawn. */
  canvas: HTMLCanvasElement | null;
  chart: Chart;
  audio: Playback;
  video: HTMLVideoElement | null;
  mic: PitchSource | null;
  settings: Pick<Settings, 'micDelay' | 'difficulty'>;
  onFinish: (result: SongResult) => void;
  /** Override the catch-up bound. Exists so tests can disable it. */
  maxCatchupBeats?: number;
}

export class Game {
  private readonly canvas: HTMLCanvasElement | null;
  private readonly ctx: CanvasRenderingContext2D | null;
  private chart: Chart;
  private readonly audio: Playback;
  private readonly video: HTMLVideoElement | null;
  private mic: PitchSource | null;
  private readonly settings: Pick<Settings, 'micDelay' | 'difficulty'>;
  private readonly onFinish: (result: SongResult) => void;

  private notes: PositionedNote[];
  private scorableLines: number;
  private readonly maxCatchupBeats: number;
  private readonly syllableCache = new Map<number, Syllable[]>();

  private noteCursor = 0;
  private lastBeat: number;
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
  private lastHitAt = 0;

  /** Points from normal notes, before rounding. */
  private score = 0;
  /** Points from golden notes, before rounding. */
  private scoreGolden = 0;
  /** Points from completed lines. */
  private scoreLine = 0;

  private running = false;
  private finished = false;

  constructor(options: GameOptions) {
    this.canvas = options.canvas;
    this.ctx = options.canvas?.getContext('2d') ?? null;
    this.chart = options.chart;
    this.audio = options.audio;
    this.video = options.video;
    this.mic = options.mic;
    this.settings = options.settings;
    this.onFinish = options.onFinish;
    this.maxCatchupBeats = options.maxCatchupBeats ?? MAX_CATCHUP_BEATS;

    this.notes = options.chart.lines.flatMap((line, lineIndex) =>
      line.notes.map((note) => ({ ...note, lineIndex })));
    // Lines made only of freestyle notes cannot be scored, so they must not
    // dilute the line bonus; otherwise a flawless run could never reach 10000.
    this.scorableLines = Math.max(1, options.chart.lines.filter((l) => l.scoreValue > 0).length);
    this.lastBeat = Math.floor(
      DETECTION_BEAT_OFFSET + options.chart.beatOf(Math.max(options.chart.start, 0)),
    ) - 1;
  }

  /**
   * The three displayed figures and their total, rounded once. Both the HUD and
   * the result card read this, so the breakdown always adds up to the total.
   */
  private scoreParts(): Omit<SongResult, 'rating'> {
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
    return this.scoreParts().total;
  }

  start(): void {
    this.running = true;
    if (this.chart.start > 0) this.audio.currentTime = this.chart.start;
    void this.audio.play();
    void this.video?.play().catch(() => {});
    requestAnimationFrame(this.loop);
  }

  stop(): void {
    this.running = false;
    this.audio.pause();
    this.video?.pause();
  }

  get paused(): boolean {
    return this.audio.paused;
  }

  pause(): void {
    this.audio.pause();
    this.video?.pause();
  }

  resume(): void {
    void this.audio.play();
    void this.video?.play().catch(() => {});
  }

  togglePause(): void {
    if (this.audio.paused) this.resume();
    else this.pause();
  }

  private readonly loop = (): void => {
    if (!this.running) return;
    const now = this.audio.currentTime;
    this.update(now);
    this.draw(now);

    const over = (this.chart.end !== null && now >= this.chart.end)
      || now >= this.chart.duration + 1.5
      || this.audio.ended;
    if (over && !this.finished) {
      this.finished = true;
      this.settleRemainingLines();
      this.stop();
      this.onFinish(this.result());
      return;
    }
    requestAnimationFrame(this.loop);
  };

  /**
   * The most that could have been scored by this point in the song: every note
   * beat already gone past, plus the line bonus of every line already settled.
   *
   * The ratings are written for a finished song, so judging a running total
   * against them calls a flawless singer "Tone Deaf" until the last chorus.
   * Scoring against what has actually been sung fixes that, and costs nothing
   * at the end, where this reaches the full 10000 and the rating is unchanged.
   */
  private maxScoreSoFar(): number {
    let consumed = 0;
    for (const note of this.notes) {
      if (note.factor === 0) continue;
      const beatsPassed = Math.min(note.duration, this.lastBeat + 1 - note.beat);
      if (beatsPassed > 0) consumed += beatsPassed * note.factor;
    }
    const notes = this.chart.scoreValue > 0
      ? ((MAX_SONG_SCORE - MAX_LINE_BONUS) / this.chart.scoreValue) * consumed
      : 0;

    let settled = 0;
    for (const line of this.chart.lines) {
      if (line.scoreValue > 0 && line.endBeat <= this.lastBeat) settled += 1;
    }
    return notes + (MAX_LINE_BONUS / this.scorableLines) * settled;
  }

  /** The score this run is on course for: what was earned, over what was on
   *  offer so far, expressed in full-song terms. */
  get pace(): number {
    const available = this.maxScoreSoFar();
    if (available <= 0) return 0;
    return Math.min(MAX_SONG_SCORE, (this.total / available) * MAX_SONG_SCORE);
  }

  result(): SongResult {
    const parts = this.scoreParts();
    return { ...parts, rating: ratingFor(this.pace) };
  }

  update(now: number): void {
    // The mic hears the singer later than the speakers play the track.
    const singTime = now - this.settings.micDelay / 1000;
    const beatNow = Math.floor(DETECTION_BEAT_OFFSET + this.chart.beatOf(singTime));
    const tone = this.mic?.currentTone() ?? -1;

    // Sample the voice every frame, not just on scoreable beats: the guide
    // line has to be continuous to be any use.
    const exactBeat = DETECTION_BEAT_OFFSET + this.chart.beatOf(singTime);
    const previous = this.trace[this.trace.length - 1];
    if (!previous || exactBeat > previous.beat) {
      const abs = this.mic?.currentToneAbs?.() ?? -1;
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

    if (this.video) {
      // UScreenSingController.pas:317 — VideoGAP + position, not minus.
      const want = now + this.chart.videoGap;
      if (want > 0 && Math.abs(this.video.currentTime - want) > 0.35) {
        this.video.currentTime = want;
      }
    }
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
      this.lastHitAt = performance.now();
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
        this.scoreLine += (MAX_LINE_BONUS / this.scorableLines) * perfection;
      }
      this.scoreAtLastLine = this.score + this.scoreGolden;
      line = lines[this.nextLineToSettle];
    }
  }

  settleRemainingLines(): void {
    this.settleLinesUpTo(Infinity);
  }

  // -------------------------------- seeking --------------------------------

  /**
   * Skip an instrumental stretch: the intro, or a gap between verses. Returns
   * false when there is nothing to skip. It never jumps over a line that is
   * being or about to be sung, so skipping can never cost points.
   */
  skipGap(): boolean {
    const now = this.audio.currentTime;
    const lines = this.chart.lines;
    if (lines.some((line) => now >= line.start - LEAD_IN && now <= line.end)) return false;

    const index = lines.findIndex((line) => line.start > now);
    const next = lines[index];
    if (!next || next.start - now < MIN_SKIPPABLE_GAP) return false;
    this.seek(this.lineEntryTime(index));
    return true;
  }

  /** Swap the microphone without interrupting the song. */
  setMic(mic: PitchSource | null): void {
    this.mic = mic;
  }

  /** Jump a fixed distance through the song, for finding a spot quickly. */
  jump(seconds: number): void {
    this.seek(this.audio.currentTime + seconds);
  }

  /**
   * Where the clock should sit to sing a line from its beginning: a run-up of
   * up to LEAD_IN seconds, but never so far back that it lands inside the line
   * before, which in a busy song is only a fraction of a second away.
   */
  private lineEntryTime(index: number): number {
    const line = this.chart.lines[index];
    if (!line) return 0;
    const previousEnd = index > 0 ? (this.chart.lines[index - 1] as ChartLine).end : 0;
    return line.start - Math.min(LEAD_IN, Math.max(0, line.start - previousEnd));
  }

  /**
   * Go back to the start of the line just sung. Pressing again keeps stepping
   * back a line; from the first one, back to the top of the song.
   */
  rewind(): void {
    const now = this.audio.currentTime;
    for (let index = this.chart.lines.length - 1; index >= 0; index -= 1) {
      const entry = this.lineEntryTime(index);
      // Strictly behind where we are, so a repeated press keeps moving back.
      if (entry < now - 0.3) {
        this.seek(entry);
        return;
      }
    }
    this.seek(Math.max(this.chart.start, 0));
  }

  /**
   * Move the clock, and the scoring state with it. Rewinding restores the
   * score as it stood before the line being returned to, so a line replayed is
   * not a line paid for twice.
   */
  private seek(time: number): void {
    const target = Math.min(Math.max(time, Math.max(this.chart.start, 0)), this.chart.duration);
    this.resyncTo(target);
    this.audio.currentTime = target;
    if (this.video) this.video.currentTime = Math.max(0, target + this.chart.videoGap);
  }

  /** Rebuild the scoring cursors for a clock reading `target`, without moving
   *  the media: used both by seeking and by retuning a chart underneath a song
   *  that is still playing. */
  private resyncTo(target: number): void {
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
   * Swap in a chart whose gap has been nudged, without interrupting playback.
   * The score is dropped: the beats already judged were judged against a
   * different alignment, so keeping them would be meaningless.
   */
  retune(chart: Chart): void {
    this.chart = chart;
    this.notes = chart.lines.flatMap((line, lineIndex) =>
      line.notes.map((note) => ({ ...note, lineIndex })));
    this.scorableLines = Math.max(1, chart.lines.filter((l) => l.scoreValue > 0).length);
    this.score = 0;
    this.scoreGolden = 0;
    this.scoreLine = 0;
    this.scoreAtLastLine = 0;
    this.nextLineToSettle = 0;
    this.lineBeingScored = -1;
    this.snapshots.clear();
    this.trail = [];
    this.trace = [];
    this.resyncTo(this.audio.currentTime);
  }

  /**
   * Where the chart puts the first syllable of the line currently on the
   * staff: the target for a tap.
   *
   * Deliberately not "the nearest note". Syllables in a quick song are only a
   * few hundred milliseconds apart, so nearest-note snaps to the wrong one as
   * soon as the chart is out by more than half that — which is precisely the
   * error worth correcting. Lines are seconds apart, and the singer can see
   * which one they are tapping against.
   */
  displayedLineStart(time: number): number | null {
    const line = this.chart.lines[this.displayedLineIndex(time)];
    return line ? this.chart.timeOf(line.startBeat) : null;
  }

  // ------------------------------- rendering -------------------------------

  /**
   * When a line may take over the staff. A run-up of up to LEAD_IN seconds,
   * but never while the line before is still being sung, nor while its last
   * beats are still being scored — the microphone lags the music, so those
   * beats land after the music has moved on. In a busy song the gap between
   * lines is a fraction of a second, and without this clamp the staff would
   * switch while the singer is still mid-line and their trail would vanish.
   */
  private lineDisplayTime(index: number): number {
    const line = this.chart.lines[index];
    if (!line) return 0;
    if (index === 0) return Math.max(0, line.start - LEAD_IN);
    const previous = this.chart.lines[index - 1] as ChartLine;
    const earliest = previous.end + this.settings.micDelay / 1000;
    return Math.min(line.start, Math.max(line.start - LEAD_IN, earliest));
  }

  displayedLineIndex(now: number): number {
    const lines = this.chart.lines;
    let index = 0;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]) break;
      if (now >= this.lineDisplayTime(i)) index = i;
      else break;
    }
    return index;
  }

  draw(now: number): void {
    const { ctx, canvas } = this;
    if (!ctx || !canvas) return;

    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    // Both dimensions, not just the width. Going full screen on a laptop keeps
    // the width (the window is already screen-wide) and only grows the height
    // as the browser chrome goes away; checking width alone left the backing
    // store at its old height and the bitmap was stretched to fit.
    const wantW = Math.round(w * dpr);
    const wantH = Math.round(h * dpr);
    if (canvas.width !== wantW || canvas.height !== wantH) {
      canvas.width = wantW;
      canvas.height = wantH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const lineIndex = this.displayedLineIndex(now);
    const line = this.chart.lines[lineIndex];
    if (!line) return;

    this.drawStaff(ctx, { x: w * 0.06, y: h * 0.30, w: w * 0.88, h: h * 0.34 }, line, now);
    this.drawLyrics(ctx, w, h, lineIndex, now);
    this.drawHud(ctx, w, h, now);
  }

  /** Map a line's beats across the staff width and its tones over its height. */
  private staffMapper(staff: Rect, line: ChartLine): StaffMap {
    const beats = Math.max(line.endBeat - line.startBeat, 1);
    const tones = line.notes.map((note) => note.tone);
    let lo = Math.min(...tones) - 3;
    let hi = Math.max(...tones) + 3;
    if (hi - lo < 12) {
      const mid = (hi + lo) / 2;
      lo = mid - 6;
      hi = mid + 6;
    }
    return {
      x: (beat: number) => staff.x + ((beat - line.startBeat) / beats) * staff.w,
      y: (tone: number) => staff.y + staff.h - ((tone - lo) / (hi - lo)) * staff.h,
      rowHeight: staff.h / (hi - lo),
      lo,
      hi,
    };
  }

  private drawStaff(ctx: CanvasRenderingContext2D, staff: Rect, line: ChartLine, now: number): void {
    const map = this.staffMapper(staff, line);
    const barHeight = Math.max(8, Math.min(22, map.rowHeight * 0.9));

    ctx.fillStyle = 'rgba(8, 10, 24, 0.45)';
    roundRect(ctx, staff.x - 14, staff.y - 14, staff.w + 28, staff.h + 28, 18);
    ctx.fill();

    for (const note of line.notes) {
      const x = map.x(note.beat);
      const x2 = map.x(note.beat + note.duration);
      const y = map.y(note.tone) - barHeight / 2;
      const golden = note.type === '*' || note.type === 'G';
      ctx.fillStyle = note.factor === 0 ? 'rgba(255,255,255,0.18)'
        : golden ? 'rgba(255, 206, 84, 0.85)' : 'rgba(255, 255, 255, 0.34)';
      roundRect(ctx, x, y, Math.max(x2 - x - 2, 4), barHeight, barHeight / 2);
      ctx.fill();
    }

    this.drawPitchTrace(ctx, map, line, barHeight);

    for (const point of this.trail) {
      if (point.tone === null) continue;
      if (point.beat < line.startBeat || point.beat > line.endBeat) continue;
      const x = map.x(point.beat);
      const y = map.y(point.tone) - barHeight / 2;
      ctx.fillStyle = point.hit ? '#4ade80' : 'rgba(248, 113, 113, 0.75)';
      roundRect(ctx, x, y + barHeight * 0.18, Math.max(map.x(point.beat + 1) - x, 3),
        barHeight * 0.64, barHeight * 0.3);
      ctx.fill();
    }

    this.drawVoice(ctx, map, staff, line, now);

    // The same clock the scoring uses, so the cursor lines up with the trail.
    const beatNow = DETECTION_BEAT_OFFSET + this.chart.beatOf(now - this.settings.micDelay / 1000);
    if (beatNow >= line.startBeat && beatNow <= line.endBeat) {
      const x = map.x(beatNow);
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x, staff.y - 10);
      ctx.lineTo(x, staff.y + staff.h + 10);
      ctx.stroke();
    }
  }

  /**
   * The singer's own pitch, as a continuous line. Each sample is folded into
   * the octave of the note it belongs to — the same fold the scoring uses — so
   * the line sits where the score says it is. Silence breaks the line rather
   * than joining across it.
   */
  private drawPitchTrace(
    ctx: CanvasRenderingContext2D,
    map: StaffMap,
    line: ChartLine,
    barHeight: number,
  ): void {
    const notes = line.notes;
    const centre = notes.length
      ? (Math.min(...notes.map((n) => n.tone)) + Math.max(...notes.map((n) => n.tone))) / 2
      : 0;

    ctx.strokeStyle = 'rgba(125, 211, 252, 0.95)';
    ctx.lineWidth = Math.max(2, barHeight * 0.22);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();

    let noteIndex = 0;
    let drawing = false;
    let previousTone: number | null = null;
    for (const point of this.trace) {
      if (point.beat < line.startBeat || point.beat > line.endBeat) continue;
      if (point.tone === null) {
        drawing = false;
        previousTone = null;
        continue;
      }
      while (noteIndex < notes.length - 1
        && (notes[noteIndex] as Note).beat + (notes[noteIndex] as Note).duration <= point.beat) {
        noteIndex += 1;
      }
      const reference = notes[noteIndex]?.tone ?? centre;
      let tone = point.tone;
      while (tone - reference > 6) tone -= 12;
      while (tone - reference < -6) tone += 12;

      const x = map.x(point.beat);
      const y = map.y(tone);
      // When the melody leaps, the octave fold leaps with it. Joining those
      // two samples would draw a near-vertical slide the singer never sang,
      // so break the line instead.
      if (drawing && previousTone !== null && Math.abs(tone - previousTone) <= 6) {
        ctx.lineTo(x, y);
      } else {
        ctx.moveTo(x, y);
        drawing = true;
      }
      previousTone = tone;
    }
    ctx.stroke();
  }

  /**
   * The singer's own voice, shown whether or not the song wants them to sing:
   * a live marker with the note they are on, and — while nothing is being
   * sung — the last few seconds of their pitch drawn freely across the staff.
   * This is what makes the gaps useful for finding a key or warming up.
   */
  private drawVoice(
    ctx: CanvasRenderingContext2D,
    map: StaffMap,
    staff: Rect,
    line: ChartLine,
    now: number,
  ): void {
    const centre = (map.lo + map.hi) / 2;
    /** The sung pitch placed on the staff, octave-folded like the scoring. */
    const place = (toneAbs: number): number => {
      let tone = toneAbs + LOWEST_MIDI - CHART_TONE_MIDI;
      while (tone - centre > 6) tone -= 12;
      while (tone - centre < -6) tone += 12;
      return tone;
    };

    // While no line is running, draw a free contour: x is simply time, the
    // last FREE_WINDOW seconds ending at the right edge.
    if (now < line.start) {
      const from = now - FREE_WINDOW;
      ctx.strokeStyle = 'rgba(125, 211, 252, 0.75)';
      ctx.lineWidth = 2.5;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      let drawing = false;
      let previous: number | null = null;
      for (const point of this.trace) {
        if (point.toneAbs === null) {
          drawing = false;
          previous = null;
          continue;
        }
        const at = this.chart.timeOf(point.beat);
        if (at < from || at > now) continue;
        const tone = place(point.toneAbs);
        const x = staff.x + ((at - from) / FREE_WINDOW) * staff.w;
        const y = map.y(tone);
        if (drawing && previous !== null && Math.abs(tone - previous) <= 6) ctx.lineTo(x, y);
        else {
          ctx.moveTo(x, y);
          drawing = true;
        }
        previous = tone;
      }
      ctx.stroke();
    }

    const heard = this.mic?.currentToneAbs?.() ?? -1;
    if (heard < 0) return;

    const y = map.y(place(heard));
    const x = staff.x + staff.w;

    // A tab on the right edge, at the pitch being sung, labelled with the note.
    ctx.fillStyle = 'rgba(125, 211, 252, 0.95)';
    ctx.beginPath();
    ctx.moveTo(x + 4, y);
    ctx.lineTo(x + 14, y - 8);
    ctx.lineTo(x + 14, y + 8);
    ctx.closePath();
    ctx.fill();

    const label = noteName(heard);
    ctx.font = `600 ${Math.round(staff.h * 0.075)}px system-ui, -apple-system, sans-serif`;
    ctx.textBaseline = 'middle';
    const width = ctx.measureText(label).width;
    // The canvas is scaled by the device pixel ratio, which getTransform knows,
    // so this is the width in the same units everything else is drawn in.
    const logicalWidth = ctx.canvas.width / (ctx.getTransform().a || 1);
    const outside = x + 18 + width + 16 <= logicalWidth;
    const boxX = outside ? x + 18 : x - width - 34;
    roundRect(ctx, boxX, y - 13, width + 16, 26, 13);
    ctx.fillStyle = 'rgba(10, 12, 20, 0.8)';
    ctx.fill();
    ctx.fillStyle = '#7dd3fc';
    ctx.fillText(label, boxX + 8, y);
  }

  private drawLyrics(ctx: CanvasRenderingContext2D, w: number, h: number, lineIndex: number, now: number): void {
    const line = this.chart.lines[lineIndex];
    if (!line) return;
    const next = this.chart.lines[lineIndex + 1];
    const fontSize = Math.round(h * 0.062);
    ctx.textBaseline = 'middle';

    const syllables = displaySyllables(line, lineIndex, this.syllableCache);
    ctx.font = `700 ${fontSize}px system-ui, -apple-system, sans-serif`;
    const widths = syllables.map((syllable) => ctx.measureText(syllable.text).width);
    let x = (w - widths.reduce((a, b) => a + b, 0)) / 2;
    const y = h * 0.78;
    const beatNow = this.chart.beatOf(now);

    syllables.forEach((syllable, i) => {
      const active = beatNow >= syllable.beat && beatNow < syllable.end;
      const sung = beatNow >= syllable.end;
      ctx.fillStyle = active ? '#ffd166' : sung ? 'rgba(255,255,255,0.55)' : '#ffffff';
      if (active) {
        ctx.shadowColor = 'rgba(255, 209, 102, 0.8)';
        ctx.shadowBlur = 18;
      }
      ctx.fillText(syllable.text, x, y);
      ctx.shadowBlur = 0;
      x += widths[i] ?? 0;
    });

    if (next) {
      ctx.font = `500 ${Math.round(fontSize * 0.62)}px system-ui, -apple-system, sans-serif`;
      ctx.fillStyle = 'rgba(255,255,255,0.4)';
      ctx.textAlign = 'center';
      ctx.fillText(next.notes.map((note) => note.text.replace(/~/g, '')).join(''), w / 2, h * 0.88);
      ctx.textAlign = 'left';
    }

    const until = line.start - now;
    if (until > 0 && until < 2.2) {
      const dots = Math.ceil(until / 0.55);
      for (let i = 0; i < dots; i++) {
        ctx.fillStyle = 'rgba(255,255,255,0.75)';
        ctx.beginPath();
        ctx.arc(w / 2 - (dots - 1) * 12 + i * 24, h * 0.70, 6, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  private drawHud(ctx: CanvasRenderingContext2D, w: number, h: number, now: number): void {
    const fresh = performance.now() - this.lastHitAt < 160;
    ctx.font = `800 ${Math.round(h * 0.075)}px system-ui, -apple-system, sans-serif`;
    ctx.textAlign = 'right';
    ctx.fillStyle = fresh ? '#4ade80' : '#ffffff';
    ctx.fillText(String(this.total), w - h * 0.04, h * 0.1);
    ctx.font = `500 ${Math.round(h * 0.026)}px system-ui, -apple-system, sans-serif`;
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    // Nothing to judge yet: a label before the first notes is just noise.
    if (this.maxScoreSoFar() >= MIN_JUDGED) {
      ctx.fillText(ratingFor(this.pace), w - h * 0.04, h * 0.165);
    }
    ctx.textAlign = 'left';

    const progress = Math.min(now / Math.max(this.chart.duration, 1), 1);
    ctx.fillStyle = 'rgba(255,255,255,0.18)';
    roundRect(ctx, h * 0.04, h * 0.945, w - h * 0.08, 6, 3);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.8)';
    roundRect(ctx, h * 0.04, h * 0.945, (w - h * 0.08) * progress, 6, 3);
    ctx.fill();
  }
}

interface Rect { x: number; y: number; w: number; h: number }

interface StaffMap {
  x(beat: number): number;
  y(tone: number): number;
  rowHeight: number;
  /** Lowest and highest chart tone the staff shows. */
  lo: number;
  hi: number;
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
 * A syllable whose text starts with "~" continues the one before it (the pitch
 * moves inside one syllable), so it is merged for display: the word stays lit
 * while the note changes.
 */
function displaySyllables(line: ChartLine, lineIndex: number, cache: Map<number, Syllable[]>): Syllable[] {
  const cached = cache.get(lineIndex);
  if (cached) return cached;

  const out: Syllable[] = [];
  for (const note of line.notes) {
    const text = note.text.replace(/~/g, '');
    const previous = out.at(-1);
    if (/^\s*~/.test(note.text) && previous) {
      previous.end = note.beat + note.duration;
      previous.text += text;
    } else {
      out.push({ text, beat: note.beat, end: note.beat + note.duration });
    }
  }
  cache.set(lineIndex, out);
  return out;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.min(r, h / 2, w / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

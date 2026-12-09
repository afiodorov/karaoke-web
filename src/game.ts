// Sing screen: the clock, the media and all the drawing.
//
// The scoring itself lives in Scorer, one per singer: a Game owns the song and
// the screen, a Scorer owns a voice. Everything that moves the clock — seeking,
// rewinding, retuning — must fan out to every scorer, or one singer would be
// scored against a different position in the song than the other.
//
// update() must stay free of DOM access: that is what lets the scoring run
// headless in tests. Only draw() touches the canvas.

import { DETECTION_BEAT_OFFSET, prepareChart, Scorer } from './scorer';
import type { PreparedChart, TracePoint, TrailPoint } from './scorer';
import type {
  Chart, ChartLine, Note, Playback, PitchSource, Settings, SongResult,
} from './types';

export { DETECTION_BEAT_OFFSET, MAX_SONG_SCORE, ratingFor, Scorer } from './scorer';

/** The detector's halftone 0 is C2, which is MIDI 36. */
const LOWEST_MIDI = 36;
/** UltraStar writes note 0 as middle C, MIDI 60. */
const CHART_TONE_MIDI = 60;
const NOTE_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];

/** "A3" and the like, from the detector's halftone index. */
export function noteName(toneAbs: number): string {
  const midi = toneAbs + LOWEST_MIDI;
  return `${NOTE_NAMES[midi % 12] ?? '?'}${Math.floor(midi / 12) - 1}`;
}

/** The first few words of a line, for saying where a seek key landed. */
function lineWords(line: ChartLine, most = 5): string {
  const words = line.notes
    .map((note) => note.text.replace(/~/g, ''))
    .join('')
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) return 'the next line';
  const shown = words.slice(0, most).join(' ');
  return words.length > most ? `${shown}…` : shown;
}

/** Seconds as m:ss, for the jump keys. */
function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** How many seconds of free singing to show while nothing is being sung. */
const FREE_WINDOW = 6;
// Land this far before the first note of a line, so the countdown dots show.
const LEAD_IN = 2;
// Only offer to skip a gap at least this long: anything shorter is musical.
const MIN_SKIPPABLE_GAP = 4;
/**
 * How long the last line stays on screen after its final note before the outro
 * takes the screen — and the backstop for a song whose track length is not
 * known. This used to be where the whole song ended.
 */
const OUTRO_GRACE = 1.5;
/**
 * What stands in for a score when nobody is listening to that singer —
 * practice mode, or a microphone that never opened. A zero with "Tone Deaf"
 * under it is the app blaming the singer for its own deafness.
 */
const NOT_SCORING = 'not scoring';
/** How long a toast stays up, and how long it takes to fade. */
const TOAST_MS = 1800;
const TOAST_FADE_MS = 300;
/** Amplitude the level meters treat as full. Singing peaks well below 1, and
 *  the noise gate runs from 0.01 to 0.3, so a 0..1 bar would never move. */
const LEVEL_FULL = 0.5;
/** Seconds of nothing at all from a microphone, while a line is running,
 *  before the screen says so. */
const UNHEARD_SECONDS = 3;
const NO_SCORE = '–';

/** How far from the nearest line a moment has to be before whatever the
 *  microphone hears there is certainly not singing. A held last note and an
 *  early breath both land inside this margin. */
const QUIET_EDGE = 1;

/** Frames of that before the average is worth reporting — about a second. */
const QUIET_FRAMES = 60;

/**
 * One singer's colours. Player 1 keeps exactly the single-player palette, so
 * nothing changes on screen until a second microphone is in play.
 */
interface PlayerColours {
  /** The pitch line over the staff. */
  trace: string;
  /** The same line while nothing is being sung, drawn freely. */
  free: string;
  hit: string;
  miss: string;
  label: string;
}

const PALETTE: readonly PlayerColours[] = [
  {
    trace: 'rgba(125, 211, 252, 0.95)',
    free: 'rgba(125, 211, 252, 0.75)',
    hit: '#4ade80',
    miss: 'rgba(248, 113, 113, 0.75)',
    label: '#7dd3fc',
  },
  {
    trace: 'rgba(192, 132, 252, 0.95)',
    free: 'rgba(192, 132, 252, 0.75)',
    hit: '#c084fc',
    miss: 'rgba(248, 113, 113, 0.55)',
    label: '#c084fc',
  },
];

function coloursFor(player: number): PlayerColours {
  return PALETTE[player % PALETTE.length] as PlayerColours;
}

/** The colour a singer is drawn in, so the HTML outside the canvas — the
 *  result columns, the microphone rows — can mark them the same way. */
export function playerColour(player: number): string {
  return coloursFor(player).label;
}

interface Syllable {
  text: string;
  beat: number;
  end: number;
}

/**
 * What the game needs from Settings. `threshold` is optional because it is
 * only used to draw the noise gate on the level meters, and the headless
 * scoring tests have no use for it.
 */
export type GameSettings =
  Pick<Settings, 'micDelay' | 'difficulty'> & Partial<Pick<Settings, 'threshold'>>;

export interface GameOptions {
  /** null runs the game headless: scoring only, nothing drawn. */
  canvas: HTMLCanvasElement | null;
  chart: Chart;
  audio: Playback;
  video: HTMLVideoElement | null;
  /** One microphone per singer; a null entry is a singer nobody can hear yet.
   *  Empty means one unheard singer, so there is always something to score. */
  mics: (PitchSource | null)[];
  settings: GameSettings;
  /** What to call each singer on the staff. Only shown when there is more
   *  than one of them: with one singer there is nobody to tell them apart
   *  from, and the screen stays as it was. */
  names?: string[];
  onFinish: (results: SongResult[]) => void;
  /** Override the catch-up bound. Exists so tests can disable it. */
  maxCatchupBeats?: number;
  /** What M does, for the key map; absent when the song has no instrumental
   *  and the key does nothing. */
  vocalsKey?: () => string;
  /** A touch screen: no keys to advertise. The page puts buttons over the
   *  canvas instead (pause panel, Skip, Show my score). */
  touch?: boolean;
}

export class Game {
  private readonly canvas: HTMLCanvasElement | null;
  private readonly ctx: CanvasRenderingContext2D | null;
  private prepared: PreparedChart;
  private readonly audio: Playback;
  private readonly video: HTMLVideoElement | null;
  private readonly settings: GameSettings;
  private readonly names: string[];
  private readonly onFinish: (results: SongResult[]) => void;
  private readonly vocalsKeyText: (() => string) | undefined;
  private readonly touch: boolean;

  /** One per singer, never empty: `scorers[0]` is always there. */
  private readonly scorers: [Scorer, ...Scorer[]];
  private readonly maxCatchupBeats: number | undefined;
  private readonly syllableCache = new Map<number, Syllable[]>();

  private running = false;
  private finished = false;
  /** Set while the track is being swapped under the song: the audio element's
   *  clock reads 0 until the new file is in, and nothing may be scored or
   *  drawn against that. */
  private held = false;

  /** A line of feedback, shown for a moment and then gone: what a seek key
   *  did, or declined to do, and where the volume went. */
  private note: { text: string; at: number } | null = null;
  /** Song time at which each singer was last heard at all, for "not hearing
   *  you". Set in `update`, so it stops while the song is paused. */
  private readonly lastHeard: number[] = [];

  /** How loud each microphone is while the chart says nobody is singing, and
   *  how many frames that average covers. The backing track coming back in
   *  through the speakers shows up here — but so does a noisy room, and only
   *  a second measurement with the song paused tells the two apart. */
  private readonly quietSum: number[] = [];
  private readonly quietFrames: number[] = [];

  constructor(options: GameOptions) {
    this.canvas = options.canvas;
    this.ctx = options.canvas?.getContext('2d') ?? null;
    this.prepared = prepareChart(options.chart);
    this.audio = options.audio;
    this.video = options.video;
    this.settings = options.settings;
    this.names = [...options.names ?? []];
    this.onFinish = options.onFinish;
    this.vocalsKeyText = options.vocalsKey;
    this.touch = options.touch ?? false;

    this.maxCatchupBeats = options.maxCatchupBeats;
    const mics = options.mics.length > 0 ? options.mics : [null];
    this.scorers = [
      this.makeScorer(mics[0] ?? null),
      ...mics.slice(1).map((mic) => this.makeScorer(mic)),
    ];
  }

  private makeScorer(mic: PitchSource | null): Scorer {
    return new Scorer({
      prepared: this.prepared,
      mic,
      settings: this.settings,
      ...(this.maxCatchupBeats === undefined ? {} : { maxCatchupBeats: this.maxCatchupBeats }),
    });
  }

  private get chart(): Chart {
    return this.prepared.chart;
  }

  /** How many people are being scored. */
  get players(): number {
    return this.scorers.length;
  }

  /** The scorers, in player order, for the drawing and the result screen. */
  get singers(): readonly Scorer[] {
    return this.scorers;
  }

  /** Player 1, who is the only player in a single-singer game. */
  private get first(): Scorer {
    return this.scorers[0];
  }

  get total(): number {
    return this.first.total;
  }

  get pace(): number {
    return this.first.pace;
  }

  result(): SongResult {
    return this.first.result();
  }

  results(): SongResult[] {
    return this.scorers.map((scorer) => scorer.result());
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

  /**
   * When the song ends.
   *
   * Emphatically **not** `chart.duration`, which is the end of the last
   * *note*: a karaoke chart stops at the last word and the recording plays on,
   * so ending there cut the outro off every song in the library — the last
   * chord, the fade, the big finish — and threw the room onto the score card
   * 1.5 s after the final syllable.
   *
   * `#END` wins where a chart sets one, since that is exactly what the header
   * is for. Otherwise the track's own length decides. If that is not known yet
   * — metadata still loading, or a stream, where `duration` is NaN or Infinity
   * — the old last-note rule is the backstop, because a song that never ends
   * is worse than one that ends early.
   */
  songEnd(): number {
    if (this.chart.end !== null) return this.chart.end;
    const track = this.audio.duration;
    if (Number.isFinite(track) && track > 0) return track;
    return this.chart.duration + OUTRO_GRACE;
  }

  /**
   * When the singing is over: the last note, plus the microphone delay, which
   * is how long the scoring keeps running after the music has moved on.
   */
  private singingEnd(): number {
    const last = this.chart.lines[this.chart.lines.length - 1];
    return last ? last.end + this.settings.micDelay / 1000 : 0;
  }

  /**
   * Is there nothing left to sing? Past this every line has been settled, so
   * the score is the whole score and stopping here is not stopping early.
   */
  pastLastLine(now = this.audio.currentTime): boolean {
    return now >= this.singingEnd();
  }

  /** Is the track playing itself out, with the words finished? */
  private inOutro(now: number): boolean {
    return this.chart.lines.length > 0 && now >= this.singingEnd() + OUTRO_GRACE;
  }

  /**
   * Show the score now rather than sitting through the rest of the track.
   * Refuses while there is still singing to come, so the right arrow goes on
   * skipping instrumental stretches mid-song instead of ending it.
   */
  finishOutro(): boolean {
    if (!this.pastLastLine()) return false;
    this.finish();
    return true;
  }

  /**
   * What a Skip button would do now: skip an instrumental stretch ('gap'),
   * show the score once the words are done ('score'), or nothing. The same
   * rules as the right arrow, for the touch screen that has none.
   */
  skipAction(): { kind: 'gap' | 'score'; until: number } | null {
    const now = this.audio.currentTime;
    if (this.pastLastLine(now)) return { kind: 'score', until: 0 };
    const target = this.skippable(now);
    return target && target.until >= 2.5 ? { kind: 'gap', until: target.until } : null;
  }

  /**
   * Say something for a moment: what a key just did, or why it did nothing.
   *
   * The seek keys were silent — the right arrow declines to skip whenever a
   * line is close, and the only evidence either way was whether the music
   * moved, which in an instrumental passage is no evidence at all. Wall clock
   * rather than song time, so it fades even while the song is paused.
   */
  toast(text: string): void {
    this.note = { text, at: performance.now() };
  }

  /** The one way a song ends: settle what is unsettled, stop, hand over. */
  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.settleRemainingLines();
    this.stop();
    this.onFinish(this.results());
  }

  private get vocalsKey(): string | null {
    return this.vocalsKeyText?.() ?? null;
  }

  /**
   * Freeze the song while the track under it is replaced — the vocals going
   * off or on. The screen keeps its last frame and no beat is judged until
   * the new file has been seeked to where the old one was.
   */
  holdClock(held: boolean): void {
    this.held = held;
  }

  private readonly loop = (): void => {
    if (!this.running) return;
    if (this.held) {
      requestAnimationFrame(this.loop);
      return;
    }
    const now = this.audio.currentTime;
    this.update(now);
    this.draw(now);

    if (now >= this.songEnd() || this.audio.ended) {
      this.finish();
      return;
    }
    requestAnimationFrame(this.loop);
  };

  update(now: number): void {
    // The mic hears the singer later than the speakers play the track.
    const singTime = now - this.settings.micDelay / 1000;
    for (const scorer of this.scorers) scorer.advance(singTime);

    // When each singer was last audible at all. Measured in song time, so it
    // stops while the song is paused, and from the start of the song rather
    // than from zero, so nobody is accused of silence before they had a turn.
    const gate = this.settings.threshold ?? 0;
    this.scorers.forEach((scorer, player) => {
      if (this.lastHeard[player] === undefined || (scorer.mic?.volume ?? 0) > gate) {
        this.lastHeard[player] = now;
      }
    });

    // What each microphone picks up when nobody is meant to be singing.
    if (this.instrumental(now)) {
      this.scorers.forEach((scorer, player) => {
        if (!scorer.mic) return;
        this.quietSum[player] = (this.quietSum[player] ?? 0) + (scorer.mic.volume ?? 0);
        this.quietFrames[player] = (this.quietFrames[player] ?? 0) + 1;
      });
    }

    if (this.video) {
      // UScreenSingController.pas:317 — VideoGAP + position, not minus.
      const want = now + this.chart.videoGap;
      if (want > 0 && Math.abs(this.video.currentTime - want) > 0.35) {
        this.video.currentTime = want;
      }
    }
  }

  settleRemainingLines(): void {
    for (const scorer of this.scorers) scorer.settleRemainingLines();
  }

  // -------------------------------- seeking --------------------------------

  /**
   * Skip an instrumental stretch: the intro, or a gap between verses. Returns
   * false when there is nothing to skip. It never jumps over a line that is
   * being or about to be sung, so skipping can never cost points.
   */
  skipGap(): boolean {
    const now = this.audio.currentTime;
    const target = this.skippable(now);
    if (!target) {
      // Past the last word there is nothing to say: `finishOutro` takes this
      // key and shows the score.
      if (this.chart.lines.some((line) => line.start > now)) {
        this.toast(this.midLine(now)
          ? 'nothing to skip — you are mid-line'
          : 'nothing to skip — the next line is coming');
      }
      return false;
    }
    this.seek(this.lineEntryTime(target.index));
    this.toast(`skipped to: ${lineWords(target.line)}`);
    return true;
  }

  /**
   * A stretch of the song with no line running and none about to, a second
   * clear of the nearest one either way: the intro, the solos, the outro.
   */
  private instrumental(now: number): boolean {
    return !this.chart.lines.some(
      (line) => now >= line.start - LEAD_IN - QUIET_EDGE && now <= line.end + QUIET_EDGE,
    );
  }

  /**
   * The average level this singer's microphone heard through those stretches,
   * or null before enough of them have gone by to mean anything. Half of the
   * answer to "is my microphone hearing the speakers"; Settings measures the
   * other half with the song paused.
   */
  heardWhileQuiet(player: number): number | null {
    const frames = this.quietFrames[player] ?? 0;
    if (frames < QUIET_FRAMES) return null;
    return (this.quietSum[player] ?? 0) / frames;
  }

  /** Is a line being sung, or about to be? */
  private midLine(now: number): boolean {
    return this.chart.lines.some((line) => now >= line.start - LEAD_IN && now <= line.end);
  }

  /**
   * The line the right arrow would skip to and how long until it starts, or
   * null when there is nothing to skip. One definition, used by the key and by
   * the screen that offers it, so the screen can never advertise a skip the
   * key then refuses.
   */
  private skippable(now: number): { index: number; line: ChartLine; until: number } | null {
    if (this.midLine(now)) return null;
    const index = this.chart.lines.findIndex((line) => line.start > now);
    const line = this.chart.lines[index];
    if (!line) return null;
    const until = line.start - now;
    return until < MIN_SKIPPABLE_GAP ? null : { index, line, until };
  }

  /** Swap one singer's microphone without interrupting the song. */
  setMic(mic: PitchSource | null, player = 0): void {
    this.scorers[player]?.setMic(mic);
    // A different microphone — or the same one reopened with the echo
    // canceller set the other way — is a different measurement.
    this.quietSum[player] = 0;
    this.quietFrames[player] = 0;
  }

  /** Rename a singer mid-song, so Settings takes effect while they watch. */
  setName(player: number, name: string): void {
    this.names[player] = name;
  }

  /**
   * Let somebody join a song that is already playing. They are scored from
   * here on — see `Scorer.join` — and appear on the staff and in the results
   * from the next frame. Returns which player they became.
   */
  addSinger(mic: PitchSource | null, name = ''): number {
    const scorer = this.makeScorer(mic);
    scorer.join(this.audio.currentTime);
    const player = this.scorers.push(scorer) - 1;
    this.names[player] = name;
    return player;
  }

  /**
   * Drop a singer who has left. Their score leaves with them: they are not on
   * the staff, and not on the result screen either. The song always keeps at
   * least one singer, so the last one cannot be removed.
   */
  removeSinger(player: number): boolean {
    if (this.scorers.length <= 1) return false;
    if (player < 0 || player >= this.scorers.length) return false;
    this.scorers.splice(player, 1);
    this.names.splice(player, 1);
    // Everything else kept per player moves up with them.
    this.lastHeard.splice(player, 1);
    this.quietSum.splice(player, 1);
    this.quietFrames.splice(player, 1);
    return true;
  }

  /** Jump a fixed distance through the song, for finding a spot quickly. */
  jump(seconds: number): void {
    this.seek(this.audio.currentTime + seconds);
    const at = this.audio.currentTime;
    const sign = seconds < 0 ? '−' : '+';
    this.toast(`${sign}${formatClock(Math.abs(seconds))} → ${formatClock(at)}`);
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
        const line = this.chart.lines[index];
        this.toast(line ? `back to: ${lineWords(line)}` : 'back to the top');
        return;
      }
    }
    this.seek(Math.max(this.chart.start, 0));
    this.toast('back to the top');
  }

  /**
   * Move the clock, and every singer's scoring state with it. Rewinding
   * restores each score as it stood before the line being returned to, so a
   * line replayed is not a line paid for twice — for any of them.
   */
  private seek(time: number): void {
    // The whole song, outro included: clamping to the last note left > unable
    // to move once the words had finished, and jumping backwards if pressed.
    const target = Math.min(
      Math.max(time, Math.max(this.chart.start, 0)),
      this.songEnd(),
    );
    for (const scorer of this.scorers) scorer.resyncTo(target);
    this.audio.currentTime = target;
    if (this.video) this.video.currentTime = Math.max(0, target + this.chart.videoGap);
  }

  /**
   * Swap in a chart whose gap has been nudged, without interrupting playback.
   * Every score is dropped: the beats already judged were judged against a
   * different alignment, so keeping them would be meaningless.
   */
  retune(chart: Chart): void {
    this.prepared = prepareChart(chart);
    this.syllableCache.clear();
    const at = this.audio.currentTime;
    for (const scorer of this.scorers) scorer.retune(this.prepared, at);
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

    // One track per singer. Each one draws its own notes, its own trace and
    // its own trail, so nobody has to work out whose line is whose.
    const staves = this.staffRects(w, h);
    staves.forEach((rect, player) => {
      const scorer = this.scorers[player];
      if (!scorer) return;
      this.drawStaff(ctx, rect, line, now, player, scorer);
      if (staves.length > 1) this.drawStaffLabel(ctx, rect, h, player, scorer, now);
    });
    // The staff keeps the last line and the trail just sung on it; the lyrics
    // give way, because the words are done and a frozen line reads as a hang.
    if (this.inOutro(now)) this.drawOutro(ctx, w, h, now);
    else this.drawLyrics(ctx, w, h, lineIndex, now);
    this.drawHud(ctx, w, h, now);
    this.drawGapWait(ctx, w, h, now);
    this.drawToast(ctx, w, h);
    // Over everything, because nothing else matters while the song is stopped.
    if (this.paused) this.drawPaused(ctx, w, h);
  }

  /**
   * A long wait with nothing to sing: say how long, and that the right arrow
   * will take you past it. Twenty seconds of intro with a static staff is the
   * moment people decide the laptop has frozen — and `skipGap` has always been
   * there, advertised only in a 12px line nobody reads from the sofa.
   */
  private drawGapWait(ctx: CanvasRenderingContext2D, w: number, h: number, now: number): void {
    const target = this.skippable(now);
    // Under 2.5 s the countdown dots take over, and they say it better. On a
    // touch screen the page's Skip button stands here and says it instead.
    if (!target || target.until < 2.5 || this.touch) return;
    ctx.textAlign = 'center';
    ctx.font = `500 ${Math.round(h * 0.026)}px system-ui, -apple-system, sans-serif`;
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.fillText(
      this.touch ? `starts in ${Math.ceil(target.until)}s`
        : `starts in ${Math.ceil(target.until)}s · → skip ahead`,
      w / 2,
      h * 0.705,
      w * 0.9,
    );
    ctx.textAlign = 'left';
  }

  /**
   * What a key just did, or why it did nothing. Bottom left, on its own plate
   * so it is legible over a music video: centred it landed on the next-line
   * preview, and anywhere lower it landed on the progress bar. Left of the
   * lyrics, which are centred, there is nothing to collide with.
   */
  private drawToast(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    const note = this.note;
    if (!note) return;
    const age = performance.now() - note.at;
    if (age > TOAST_MS) {
      this.note = null;
      return;
    }

    const fontSize = Math.round(h * 0.024);
    ctx.font = `500 ${fontSize}px system-ui, -apple-system, sans-serif`;
    const width = ctx.measureText(note.text).width;
    const padX = fontSize * 0.9;
    const padY = fontSize * 0.55;
    const x = w * 0.06;                 // the staff's own left edge
    const y = h * 0.9;

    ctx.save();
    ctx.globalAlpha = Math.min(1, (TOAST_MS - age) / TOAST_FADE_MS);
    ctx.fillStyle = 'rgba(8, 10, 24, 0.82)';
    roundRect(ctx, x, y - fontSize / 2 - padY,
      width + padX * 2, fontSize + padY * 2, (fontSize + padY * 2) / 2);
    ctx.fill();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(255,255,255,0.88)';
    ctx.fillText(note.text, x + padX, y);
    ctx.restore();
    ctx.textAlign = 'left';
  }

  /**
   * Paused. The loop keeps running and redrawing the same frame, so without
   * this the screen simply froze: from three metres away that is a laptop that
   * has died, with no word about why or how to get going again. It doubles as
   * the key map, which is why `?` opens it.
   */
  private drawPaused(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    const touch = this.touch;
    ctx.fillStyle = 'rgba(5, 6, 15, 0.78)';
    ctx.fillRect(0, 0, w, h);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#ffffff';
    ctx.font = `800 ${Math.round(h * 0.085)}px system-ui, -apple-system, sans-serif`;
    ctx.fillText('Paused', w / 2, h * 0.24);

    const headers = this.chart.headers;
    const artist = headers.ARTIST ?? '';
    const title = headers.TITLE ?? '';
    const song = artist && title ? `${artist} — ${title}` : title || artist;
    if (song) {
      ctx.font = `500 ${Math.round(h * 0.029)}px system-ui, -apple-system, sans-serif`;
      ctx.fillStyle = 'rgba(255,255,255,0.55)';
      ctx.fillText(song, w / 2, h * 0.32, w * 0.8);
    }

    // The page's buttons sit where the key map would be.
    if (touch) return;
    // Big enough to read from the sofa, which the 12px hints line never was.
    const keys: [string, string][] = [
      ['Space', 'carry on singing'],
      ['←', 'back to the line just sung'],
      ['→', 'skip ahead · the score, once the words are done'],
      ['< >', 'a minute back or forward'],
      ...(this.vocalsKey
        ? [
          ['↑ ↓', 'vocals up or down 5%'],
          ['Shift ↑ ↓', 'turn the music up or down'],
          ['M', this.vocalsKey],
        ] as [string, string][]
        : [['↑ ↓', 'turn the music down or up'] as [string, string]]),
      ['S', 'settings — microphones and names'],
      ['F', 'full screen'],
      ['Backspace', 'finish and show the score (Esc too)'],
    ];
    const size = Math.round(h * 0.024);
    const step = size * 1.75;
    const top = h * 0.45;
    ctx.font = `600 ${size}px system-ui, -apple-system, sans-serif`;
    const keyWidth = Math.max(...keys.map(([key]) => ctx.measureText(key).width));
    const column = w / 2 - keyWidth / 2 - size * 0.6;

    keys.forEach(([key, what], row) => {
      const y = top + row * step;
      ctx.textAlign = 'right';
      ctx.font = `600 ${size}px system-ui, -apple-system, sans-serif`;
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.fillText(key, column + keyWidth, y);
      ctx.textAlign = 'left';
      ctx.font = `400 ${size}px system-ui, -apple-system, sans-serif`;
      ctx.fillStyle = 'rgba(255,255,255,0.55)';
      ctx.fillText(what, column + keyWidth + size, y);
    });
    ctx.textAlign = 'left';
  }

  /**
   * How loud this singer is, with the noise gate marked, and a word when
   * nothing at all is arriving. `Mic.volume` was written on every worklet
   * message and read by nothing, so the commonest failure in the room — a
   * microphone that is live but muted at the switch, or too quiet for the gate
   * — was invisible until the song ended on zero.
   */
  private drawLevel(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    width: number,
    h: number,
    player: number,
    scorer: Scorer,
    now: number,
    align: 'left' | 'right' = 'left',
  ): void {
    if (scorer.mic === null) return;          // nothing to show: not scoring
    const height = Math.max(3, h * 0.006);
    const level = Math.min(1, (scorer.mic.volume ?? 0) / LEVEL_FULL);
    const gate = Math.min(1, (this.settings.threshold ?? 0) / LEVEL_FULL);

    ctx.fillStyle = 'rgba(255,255,255,0.14)';
    roundRect(ctx, x, y, width, height, height / 2);
    ctx.fill();
    if (level > 0.01) {
      // Above the gate it is being heard; below it, it is silence as far as the
      // scoring is concerned, and that is worth seeing.
      ctx.fillStyle = level > gate ? coloursFor(player).hit : 'rgba(255,255,255,0.3)';
      roundRect(ctx, x, y, Math.max(width * level, height), height, height / 2);
      ctx.fill();
    }
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.fillRect(x + width * gate, y - height * 0.6, 1.5, height * 2.2);

    const silence = now - (this.lastHeard[player] ?? now);
    if (silence > UNHEARD_SECONDS && this.midLine(now)) {
      ctx.font = `500 ${Math.round(h * 0.021)}px system-ui, -apple-system, sans-serif`;
      ctx.fillStyle = '#fbbf24';
      const who = this.scorers.length > 1 ? this.nameOf(player) : 'you';
      // Anchored on whichever end the meter is anchored to, or the warning
      // runs off the screen it is warning on.
      ctx.textAlign = align;
      ctx.fillText(`not hearing ${who} — ${this.touch ? 'open Settings' : 'press S'}`, align === 'left' ? x : x + width,
        y + height + h * 0.024);
      ctx.textAlign = 'left';
    }
  }

  /** Map a line's beats across the staff width and its tones over its height. */
  /**
   * Where each singer's staff goes: one per voice, stacked, or the single
   * staff a solo screen has always had, in exactly the place it has always
   * been.
   *
   * Two voices used to share one staff. The notes were drawn once and both
   * singers' traces crossed them, which made whose line was whose a matter of
   * remembering which colour you were, and forced the hit-and-miss trails into
   * lanes inside a note bar that is eight pixels tall at its smallest. Two
   * tracks cost each singer half the height and give them a staff, a name and
   * a score that are unambiguously theirs.
   */
  // Public for the layout tests: the solo screen's geometry is load-bearing,
  // and two staves that overlap each other, the lyrics or the header would be
  // a silent regression nobody notices until two people are singing.
  staffRects(w: number, h: number): Rect[] {
    const x = w * 0.06;
    const width = w * 0.88;
    const count = this.scorers.length;
    if (count < 2) return [{ x, y: h * 0.30, w: width, h: h * 0.34 }];
    // The band the lyrics and the score readouts leave free, less a gutter per
    // staff for the name row that sits above it.
    const top = h * 0.17;
    const bottom = h * 0.70;
    const gutter = h * 0.075;
    const each = (bottom - top - gutter * (count - 1)) / count;
    return Array.from({ length: count }, (_, player) => ({
      x, y: top + player * (each + gutter), w: width, h: each,
    }));
  }

  /**
   * Whose staff this is, and how they are doing: a dot and the name in their
   * own colour on the left, their score and rating on the right, on the row
   * above their own notes. With two singers this is the only place a score
   * appears — beside the name, over the staff it belongs to.
   */
  private drawStaffLabel(
    ctx: CanvasRenderingContext2D,
    staff: Rect,
    h: number,
    player: number,
    scorer: Scorer,
    now: number,
  ): void {
    const colours = coloursFor(player);
    const y = staff.y - h * 0.036;
    const dot = h * 0.0105;
    ctx.textBaseline = 'middle';

    ctx.fillStyle = colours.label;
    ctx.beginPath();
    ctx.arc(staff.x + dot, y, dot, 0, Math.PI * 2);
    ctx.fill();
    ctx.textAlign = 'left';
    ctx.font = `650 ${Math.round(h * 0.03)}px system-ui, -apple-system, sans-serif`;
    const nameX = staff.x + dot * 3.6;
    const name = this.nameOf(player);
    ctx.fillText(name, nameX, y);
    // Their level, right where their name is: the answer to "can it hear me?"
    // next to the answer to "which one am I?".
    this.drawLevel(ctx, nameX + ctx.measureText(name).width + h * 0.02,
      y - h * 0.003, h * 0.085, h, player, scorer, now);

    ctx.textAlign = 'right';
    const right = staff.x + staff.w;
    // Nobody is hearing this singer, so there is no score to show and no
    // rating to give them. Nothing to judge yet gets the same silence: a label
    // before the first notes is just noise.
    const silent = scorer.mic === null;
    const rating = silent ? NOT_SCORING : scorer.ratingSoFar;
    let used = 0;
    if (rating !== null) {
      ctx.font = `500 ${Math.round(h * 0.022)}px system-ui, -apple-system, sans-serif`;
      ctx.fillStyle = 'rgba(255,255,255,0.5)';
      ctx.fillText(rating, right, y);
      used = ctx.measureText(rating).width + h * 0.018;
    }
    // The same flash the solo score gives on a hit, so a singer can see their
    // own number answer them without reading it.
    const fresh = !silent && performance.now() - scorer.lastHitAt < 160;
    ctx.font = `700 ${Math.round(h * 0.034)}px system-ui, -apple-system, sans-serif`;
    ctx.fillStyle = fresh ? colours.hit : silent ? 'rgba(255,255,255,0.35)' : '#ffffff';
    ctx.fillText(silent ? NO_SCORE : String(scorer.total), right - used, y);
    ctx.textAlign = 'left';
  }

  /** What to call a singer on the staff: their name, or which singer they are. */
  private nameOf(player: number): string {
    return (this.names[player] ?? '').trim() || `Singer ${player + 1}`;
  }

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

  private drawStaff(
    ctx: CanvasRenderingContext2D,
    staff: Rect,
    line: ChartLine,
    now: number,
    player: number,
    scorer: Scorer,
  ): void {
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

    // This singer's pitch and this singer's hits, in their own colour, on
    // their own notes. The live marker goes on last, over everything.
    const colours = coloursFor(player);
    this.drawPitchTrace(ctx, map, line, barHeight, scorer.tracePoints, colours);
    this.drawTrail(ctx, map, line, barHeight, scorer.trailPoints, colours);
    this.drawVoice(ctx, map, staff, line, now, scorer, colours);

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
   * The beats this singer was judged on: green where they hit, red where they
   * missed, down the middle of the note they were aimed at. These used to be
   * split into one lane per singer so that two people on one staff did not
   * hide each other; each singer has their own staff now, so the blocks get
   * the full height of the bar back and are legible again.
   */
  private drawTrail(
    ctx: CanvasRenderingContext2D,
    map: StaffMap,
    line: ChartLine,
    barHeight: number,
    trail: readonly TrailPoint[],
    colours: PlayerColours,
  ): void {
    const lane = barHeight * 0.64;
    const top = barHeight * 0.18;
    for (const point of trail) {
      if (point.tone === null) continue;
      if (point.beat < line.startBeat || point.beat > line.endBeat) continue;
      const x = map.x(point.beat);
      const y = map.y(point.tone) - barHeight / 2;
      ctx.fillStyle = point.hit ? colours.hit : colours.miss;
      roundRect(ctx, x, y + top, Math.max(map.x(point.beat + 1) - x, 3),
        lane, Math.min(barHeight * 0.3, lane / 2));
      ctx.fill();
    }
  }

  /**
   * One singer's pitch, as a continuous line. Each sample is folded into the
   * octave of the note it belongs to — the same fold the scoring uses — so the
   * line sits where the score says it is. Silence breaks the line rather than
   * joining across it.
   */
  private drawPitchTrace(
    ctx: CanvasRenderingContext2D,
    map: StaffMap,
    line: ChartLine,
    barHeight: number,
    trace: readonly TracePoint[],
    colours: PlayerColours,
  ): void {
    const notes = line.notes;
    const centre = notes.length
      ? (Math.min(...notes.map((n) => n.tone)) + Math.max(...notes.map((n) => n.tone))) / 2
      : 0;

    ctx.strokeStyle = colours.trace;
    ctx.lineWidth = Math.max(2, barHeight * 0.22);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();

    let noteIndex = 0;
    let drawing = false;
    let previousTone: number | null = null;
    for (const point of trace) {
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
   * One singer's voice, shown whether or not the song wants them to sing: a
   * live marker with the note they are on, and — while nothing is being sung —
   * the last few seconds of their pitch drawn freely across the staff. This is
   * what makes the gaps useful for finding a key or warming up.
   */
  private drawVoice(
    ctx: CanvasRenderingContext2D,
    map: StaffMap,
    staff: Rect,
    line: ChartLine,
    now: number,
    scorer: Scorer,
    colours: PlayerColours,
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
      ctx.strokeStyle = colours.free;
      ctx.lineWidth = 2.5;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      let drawing = false;
      let previous: number | null = null;
      for (const point of scorer.tracePoints) {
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

    const heard = scorer.mic?.currentToneAbs?.() ?? -1;
    if (heard < 0) return;

    const y = map.y(place(heard));
    const x = staff.x + staff.w;

    // A tab on the right edge, at the pitch being sung, labelled with the note.
    ctx.fillStyle = colours.trace;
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
    ctx.fillStyle = colours.label;
    ctx.fillText(label, boxX + 8, y);
  }

  private drawLyrics(ctx: CanvasRenderingContext2D, w: number, h: number, lineIndex: number, now: number): void {
    const line = this.chart.lines[lineIndex];
    if (!line) return;
    const next = this.chart.lines[lineIndex + 1];
    const nominal = Math.round(h * 0.062);
    let fontSize = nominal;
    ctx.textBaseline = 'middle';

    const syllables = displaySyllables(line, lineIndex, this.syllableCache);
    const lyricFont = (size: number): string =>
      `700 ${size}px system-ui, -apple-system, sans-serif`;
    ctx.font = lyricFont(fontSize);
    let widths = syllables.map((syllable) => ctx.measureText(syllable.text).width);
    let total = widths.reduce((a, b) => a + b, 0);

    // Scale a long line down until it fits. The nominal size comes off the
    // *height*, so a wordy line — a fast Spanish verse, a rap — ran off both
    // edges of a wide screen and off most of a narrow one: x went negative and
    // the first and last words were drawn outside the canvas, which are
    // exactly the words the singer needs. A complete small line beats a big
    // one with its ends cut off, so there is no floor on this.
    const fits = w * 0.92;
    if (total > fits) {
      fontSize = Math.max(8, Math.floor(fontSize * (fits / total)));
      ctx.font = lyricFont(fontSize);
      widths = syllables.map((syllable) => ctx.measureText(syllable.text).width);
      total = widths.reduce((a, b) => a + b, 0);
    }
    let x = (w - total) / 2;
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
      // The nominal size, not the current line's: how long *this* line is says
      // nothing about the next one, and maxWidth below fits it either way.
      const nextText = next.notes.map((note) => note.text.replace(/~/g, '')).join('');
      let nextSize = Math.round(nominal * 0.62);
      const nextFont = (size: number): string =>
        `500 ${size}px system-ui, -apple-system, sans-serif`;
      ctx.font = nextFont(nextSize);
      // Smaller, the way the current line is, rather than squeezed sideways
      // by maxWidth: on a phone in portrait that left letters overlapping.
      const nextWidth = ctx.measureText(nextText).width;
      if (nextWidth > w * 0.92) {
        nextSize = Math.max(8, Math.floor(nextSize * (w * 0.92 / nextWidth)));
        ctx.font = nextFont(nextSize);
      }
      ctx.fillStyle = 'rgba(255,255,255,0.4)';
      ctx.textAlign = 'center';
      ctx.fillText(nextText, w / 2, h * 0.88, w * 0.92);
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

  /**
   * The outro: the words are finished and the track is playing itself out. It
   * says so, and says how long for, so that nobody mistakes the last chord of
   * their song for a frozen laptop — and offers the score to anyone who would
   * rather not wait for the fade.
   */
  private drawOutro(ctx: CanvasRenderingContext2D, w: number, h: number, now: number): void {
    ctx.textAlign = 'center';
    ctx.font = `600 ${Math.round(h * 0.044)}px system-ui, -apple-system, sans-serif`;
    ctx.fillStyle = 'rgba(255,255,255,0.72)';
    ctx.fillText('That’s the song', w / 2, h * 0.77);

    const left = Math.round(this.songEnd() - now);
    ctx.font = `500 ${Math.round(h * 0.026)}px system-ui, -apple-system, sans-serif`;
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.fillText(
      this.touch ? (left > 0 ? `playing out · ${left}s` : '')
        : left > 0 ? `playing out · ${left}s · → for the score now` : '→ for the score',
      w / 2,
      h * 0.845,
    );
    ctx.textAlign = 'left';
  }

  private drawHud(ctx: CanvasRenderingContext2D, w: number, h: number, now: number): void {
    // A solo singer keeps the big corner score exactly where it has always
    // been. With two, the score sits on each singer's own staff instead, in
    // `drawStaffLabel`: a number in the corner of the screen cannot say whose
    // it is, and a stack of two in one corner says it worst of all.
    const solo = this.scorers[0];
    if (this.scorers.length === 1 && solo) {
      const right = w - h * 0.04;
      const top = h * 0.1;
      ctx.textAlign = 'right';
      const silent = solo.mic === null;
      const fresh = !silent && performance.now() - solo.lastHitAt < 160;
      ctx.font = `800 ${Math.round(h * 0.075)}px system-ui, -apple-system, sans-serif`;
      ctx.fillStyle = fresh ? coloursFor(0).hit : silent ? 'rgba(255,255,255,0.35)' : '#ffffff';
      ctx.fillText(silent ? NO_SCORE : String(solo.total), right, top);

      ctx.font = `500 ${Math.round(h * 0.026)}px system-ui, -apple-system, sans-serif`;
      ctx.fillStyle = 'rgba(255,255,255,0.6)';
      // Practice, or a microphone that never opened: say so rather than
      // handing out a rating for singing nobody heard. Nothing to judge yet
      // gets the same silence — a label before the first notes is noise.
      const rating = silent ? NOT_SCORING : solo.ratingSoFar;
      if (rating !== null) ctx.fillText(rating, right, top + h * 0.065);
      ctx.textAlign = 'left';
      const width = h * 0.1;
      this.drawLevel(ctx, right - width, top + h * 0.09, width, h, 0, solo, now, 'right');
    }

    // Against the whole song, outro included: a bar that filled at the last
    // word then sat still for thirty seconds said the song was over when it
    // was not.
    const progress = Math.min(now / Math.max(this.songEnd(), 1), 1);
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

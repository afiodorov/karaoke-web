/**
 * Shared types. SongEntry and MANIFEST_VERSION are the contract with
 * scripts/scan_songs.py — change one and you must change the other.
 */

export const MANIFEST_VERSION = 2;

/** One row of public/songs.json, produced by scan_songs.py. */
export interface SongEntry {
  id: string;
  txt: string;
  title: string;
  artist: string;
  language: string;
  genre: string;
  year: string;
  edition: string;
  audio: string;
  /** The same track with the vocals removed, if the library has one: what M
   *  switches to while singing. */
  instrumental: string | null;
  video: string | null;
  cover: string | null;
  background: string | null;
  bpm: number;
  gap: number;
  /** Milliseconds of correction shipped with the library, from song-overrides.json. */
  gapOffset?: number;
  start: number;
  end: number | null;
  videoGap: number;
  duration: number;
  noteCount: number;
  goldenCount: number;
  scoreValue: number;
  minTone: number;
  maxTone: number;
  players: number;
}

export interface Manifest {
  version: number;
  songs: SongEntry[];
}

/** The note kinds an UltraStar chart line can start with. */
export type NoteType = ':' | '*' | 'F' | 'R' | 'G';

export interface Note {
  /** Start of the note, in beats from the song's zero. */
  beat: number;
  /** Length of the note, in beats. */
  duration: number;
  /** Semitone, absolute on the chart's own grid; 0 is a C. */
  tone: number;
  /** The syllable. Trailing spaces are meaningful: they separate words. */
  text: string;
  type: NoteType;
  /** Score weight: normal 1, golden 2, freestyle 0. */
  factor: number;
}

export interface ChartLine {
  notes: Note[];
  startBeat: number;
  endBeat: number;
  /** Seconds. */
  start: number;
  /** Seconds. */
  end: number;
  /** Sum of duration × factor over this line's notes, as USDX's Line.ScoreValue. */
  scoreValue: number;
}

export interface Chart {
  headers: Record<string, string>;
  lines: ChartLine[];
  bpm: number;
  /** Seconds per beat, already including UltraStar's ×4 on the header BPM. */
  beatDuration: number;
  /** Seconds, including any tuning offset applied on top of the header. */
  gap: number;
  /** Milliseconds added to the chart's own GAP header to align it. */
  gapOffset: number;
  /** Sum of duration × factor over every note; the scoring denominator. */
  scoreValue: number;
  noteCount: number;
  players: number;
  minTone: number;
  maxTone: number;
  start: number;
  end: number | null;
  videoGap: number;
  duration: number;
  timeOf(beat: number): number;
  beatOf(time: number): number;
}

export type Difficulty = 0 | 1 | 2;

export interface Settings {
  deviceId: string;
  /** What to call the first singer on screen. Empty means "Singer 1". */
  singerName: string;
  /** Score a second person on a second microphone. */
  secondSinger: boolean;
  /** The second singer's microphone. '' is the system default, which is
   *  almost always wrong for them — it is usually the first singer's. */
  secondDeviceId: string;
  /** What to call the second singer. Empty means "Singer 2". */
  secondSingerName: string;
  /** 0 easy (±2 semitones), 1 medium (±1), 2 hard (exact). */
  difficulty: Difficulty;
  /** Milliseconds the microphone lags the speakers. */
  micDelay: number;
  /** How loud the backing track plays, 0..1. The up and down arrows set it
   *  while singing, because the laptop is usually across the room. */
  volume: number;
  /** How loud the vocals start, 0..1, on songs that have an instrumental: 1 is
   *  the recording, 0 the instrumental. M and the vocals button still change
   *  it for that song. A phone plays one file at a time, so there it is 0 or 1. */
  vocals: number;
  /** Peak amplitude below which a window counts as silence. */
  threshold: number;
  /** Foldback: how much of the singer's own microphone goes back through the
   *  speakers, 0..1. 0 is off, and off is the default — a microphone and a
   *  speaker in one room feed back, and only the room can say whether these
   *  two do. */
  monitor: number;
  echoCancellation: boolean;
  showVideo: boolean;
  practice: boolean;
  /** Show the chart-tuning keys while singing. Off, so nobody detunes a song by accident. */
  tuning: boolean;
  /** Set once the phone defaults (no vocals, no video) have been applied, so
   *  they are applied once and a later choice in Settings sticks. */
  phoneDefaults?: boolean;
  /** ios-audio hack: set once the iPad defaults (see ios-audio.ts) are in. */
  ipadDefaults?: boolean;
}

/**
 * Posted from the AudioWorklet to the main thread.
 *
 * A union rather than optional fields: when nothing was heard there is no
 * pitch at all, so there is no sentinel value to misread, and reading `tone`
 * without checking `valid` does not compile.
 */
/** A chunk of raw microphone input, for the take: `at` is the microphone
 *  context's time of its first sample. */
export interface PcmMessage {
  pcm: Float32Array;
  at: number;
}

export type PitchMessage =
  | {
    valid: false;
    /** Peak amplitude of the window, 0..1. */
    volume: number;
  }
  | {
    valid: true;
    volume: number;
    /** 0..48, 0 = C2. Not used yet; `tone` is derived from it. */
    toneAbs: number;
    /** Pitch class 0..11, 0 = C. */
    tone: number;
  };

/** What the mic exposes to the game; lets tests supply a fake. */
export interface PitchSource {
  /**
   * Peak amplitude of the most recent window, 0..1, where the source knows
   * it. Only ever used to show a level and to say "nothing is reaching us";
   * the scoring never looks at it.
   */
  readonly volume?: number;
  /** Pitch class 0..11, or -1 when nothing was heard recently. */
  currentTone(maxAgeMs?: number): number;
  /**
   * Halftone index 0..48 over C2–C6, or -1. Scoring folds octaves away, but
   * showing the singer their actual note needs the octave kept.
   */
  currentToneAbs?(maxAgeMs?: number): number;
}

export interface SongResult {
  total: number;
  notes: number;
  golden: number;
  lineBonus: number;
  rating: string;
}

/**
 * The slice of HTMLMediaElement the game drives. HTMLAudioElement satisfies
 * it structurally, and tests can supply a plain object.
 */
export interface Playback {
  currentTime: number;
  /**
   * The track's own length in seconds — NaN until the metadata is in, and
   * Infinity for a stream. This is the only thing that knows where a song
   * ends: the chart stops at the last word, the recording does not.
   */
  readonly duration: number;
  readonly paused: boolean;
  readonly ended: boolean;
  play(): Promise<void>;
  pause(): void;
}

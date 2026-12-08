/**
 * Plays a song with its vocals at any level, from two files:
 * the recording and its instrumental.
 *
 * The recording is instrumental + vocals, so
 *
 *     recording × g + instrumental × (1 − g) = instrumental + g × vocals
 *
 * and the vocal level is nothing but two gains. That only holds if the two
 * play in lockstep: they share the whole band, so a drift of even a
 * millisecond turns it into a flanger. Two <audio> elements cannot hold that,
 * so both files are decoded whole and started on the same sample through Web
 * Audio. The price is a download and decode of both files before the first
 * note — a few seconds, and ~170 MB of decoded audio for a four-minute song.
 * Songs without an instrumental, and a mixer that fails to load, stay on the
 * plain <audio> element.
 *
 * Implements `Playback`, which is all the Game asks of a track, and dispatches
 * `play` and `pause` like a media element so the same listeners work.
 */
import type { Playback } from './types';

/** How fast a level change glides, in seconds: quick, but not a click. */
const GLIDE = 0.03;

export class MixPlayer extends EventTarget implements Playback {
  private readonly ctx: AudioContext;
  private readonly recording: AudioBuffer;
  private readonly instrumental: AudioBuffer;
  private readonly recordingGain: GainNode;
  private readonly instrumentalGain: GainNode;
  private readonly master: GainNode;
  private sources: AudioBufferSourceNode[] = [];
  /** ctx.currentTime at which position 0 would have played, while playing. */
  private origin = 0;
  /** Where the track stands while paused. */
  private position = 0;
  private playing = false;
  private finished = false;
  private level = 1;

  private constructor(ctx: AudioContext, recording: AudioBuffer, instrumental: AudioBuffer) {
    super();
    this.ctx = ctx;
    this.recording = recording;
    this.instrumental = instrumental;
    this.master = ctx.createGain();
    this.master.connect(ctx.destination);
    this.recordingGain = ctx.createGain();
    this.instrumentalGain = ctx.createGain();
    this.recordingGain.connect(this.master);
    this.instrumentalGain.connect(this.master);
    this.setVocals(1, true);
  }

  /** Fetch and decode both files. Rejects if either fails or takes too long. */
  static async load(
    recordingUrl: string,
    instrumentalUrl: string,
    timeoutMs = 60_000,
  ): Promise<MixPlayer> {
    const ctx = new AudioContext({ latencyHint: 'playback' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const fetchDecode = async (url: string): Promise<AudioBuffer> => {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error(`the track returned ${response.status}`);
      return ctx.decodeAudioData(await response.arrayBuffer());
    };
    try {
      const [recording, instrumental] = await Promise.all([
        fetchDecode(recordingUrl), fetchDecode(instrumentalUrl),
      ]);
      return new MixPlayer(ctx, recording, instrumental);
    } catch (error) {
      void ctx.close();
      if (controller.signal.aborted) throw new Error('it took too long to load');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The vocals' level, 0..1: 1 is the recording, 0 the instrumental. */
  get vocals(): number {
    return this.level;
  }

  setVocals(level: number, immediate = false): void {
    this.level = Math.min(1, Math.max(0, level));
    const now = this.ctx.currentTime;
    for (const [gain, value] of [
      [this.recordingGain, this.level],
      [this.instrumentalGain, 1 - this.level],
    ] as const) {
      gain.gain.cancelScheduledValues(now);
      if (immediate) gain.gain.value = value;
      else gain.gain.setTargetAtTime(value, now, GLIDE);
    }
  }

  get volume(): number {
    return this.master.gain.value;
  }

  set volume(value: number) {
    this.master.gain.value = value;
  }

  get duration(): number {
    return Math.min(this.recording.duration, this.instrumental.duration);
  }

  get currentTime(): number {
    if (!this.playing) return this.position;
    return Math.min(this.ctx.currentTime - this.origin, this.duration);
  }

  set currentTime(time: number) {
    const target = Math.min(Math.max(time, 0), this.duration);
    this.finished = false;
    if (this.playing) this.startAt(target);
    else this.position = target;
  }

  get paused(): boolean {
    return !this.playing;
  }

  get ended(): boolean {
    return this.finished;
  }

  async play(): Promise<void> {
    if (this.playing) return;
    await this.ctx.resume();
    if (this.finished) {
      this.finished = false;
      this.position = 0;
    }
    this.playing = true;
    this.startAt(this.position);
    this.dispatchEvent(new Event('play'));
  }

  pause(): void {
    if (!this.playing) return;
    this.position = this.currentTime;
    this.stopSources();
    this.playing = false;
    this.dispatchEvent(new Event('pause'));
  }

  /** Stop for good and give the audio device back. */
  close(): void {
    this.stopSources();
    this.playing = false;
    void this.ctx.close().catch(() => {});
  }

  /** Both tracks from `time`, started on the same sample: that is the lock. */
  private startAt(time: number): void {
    this.stopSources();
    const when = this.ctx.currentTime;
    this.origin = when - time;
    const started = [
      this.source(this.recording, this.recordingGain),
      this.source(this.instrumental, this.instrumentalGain),
    ];
    for (const source of started) source.start(when, time);
    this.sources = started;
    // One of the pair is enough to say the track has run out.
    const [first] = started;
    if (first) {
      first.onended = () => {
        if (this.sources !== started || !this.playing) return;   // stopped, not finished
        this.position = this.duration;
        this.playing = false;
        this.finished = true;
        this.dispatchEvent(new Event('pause'));
      };
    }
  }

  private source(buffer: AudioBuffer, gain: GainNode): AudioBufferSourceNode {
    const node = this.ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(gain);
    return node;
  }

  private stopSources(): void {
    const old = this.sources;
    this.sources = [];
    for (const node of old) {
      node.onended = null;
      try { node.stop(); } catch { /* never started */ }
      node.disconnect();
    }
  }
}

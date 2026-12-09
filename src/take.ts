/**
 * The take: what each singer's microphone heard, laid out on the song's own
 * timeline, so it can be downloaded after the song — alone, or over the
 * instrumental.
 *
 * Kept in memory only, and dropped when the next song starts. Nothing leaves
 * the browser unless somebody presses a download button.
 *
 * **Placed by song time, not appended.** A chunk lands where the song was
 * when it was sung, less the microphone delay from Settings (the same number
 * the scorer uses). So a rewind sings over the line again — the last take of
 * a line wins — a pause records nothing, and the file lines up with the
 * instrumental from 0 without anybody having to slide it.
 *
 * **One anchor per stretch of playback.** Each chunk's own estimate of where
 * it belongs jitters by a few milliseconds (two clocks read on the main
 * thread), and placing every chunk by its own estimate would leave clicks
 * between them. So the first chunk after a play, seek or new microphone sets
 * the offset between the microphone's clock and the song, and the chunks
 * after it follow on sample-exactly until the estimate wanders further than
 * `REANCHOR` — which is a seek, not jitter.
 *
 * Stored in one-second blocks, only where something was sung over, so a
 * singer who joins for the last chorus costs a few seconds of memory.
 */

/** Further than this between the anchor and a chunk's estimate is a seek. */
export const REANCHOR = 0.1;

export interface SongClock {
  /** Where the song is, in seconds. */
  time: number;
  /** False while paused, loading, or swapping tracks: nothing is recorded. */
  playing: boolean;
}

interface Voice {
  rate: number;
  blocks: Map<number, Float32Array>;
  /** Song time minus microphone context time, for the stretch being played. */
  anchor: number | null;
}

export class Take {
  private readonly voices: Voice[] = [];

  constructor(
    private readonly clock: () => SongClock,
    /** Seconds from the singer hearing a note to the microphone hearing it,
     *  for a microphone at this sample rate. */
    private readonly delay: (rate: number) => number,
  ) {}

  /**
   * A chunk of one singer's microphone. `at` is the microphone context's time
   * of its first sample and `now` that context's time on arrival.
   */
  push(player: number, pcm: Float32Array, at: number, now: number, rate: number): void {
    const voice = this.voiceFor(player, rate);
    const clock = this.clock();
    if (!clock.playing) {
      voice.anchor = null;
      return;
    }
    const estimate = clock.time - (now - at) - this.delay(rate) - at;
    if (voice.anchor === null || Math.abs(estimate - voice.anchor) > REANCHOR) {
      voice.anchor = estimate;
    }
    this.write(voice, at + voice.anchor, pcm, rate);
  }

  /** A new microphone for this singer: a new clock, so a new anchor. */
  reanchor(player: number): void {
    const voice = this.voices[player];
    if (voice) voice.anchor = null;
  }

  /** Which singers have anything recorded at all. */
  get singers(): number[] {
    return this.voices.flatMap((voice, player) => (voice && voice.blocks.size > 0 ? [player] : []));
  }

  /** One singer's take from the top of the song, at its own sample rate. */
  voice(player: number): { samples: Float32Array; rate: number } | null {
    const voice = this.voices[player];
    if (!voice || voice.blocks.size === 0) return null;
    const last = Math.max(...voice.blocks.keys());
    const samples = new Float32Array((last + 1) * voice.rate);
    for (const [index, block] of voice.blocks) samples.set(block, index * voice.rate);
    return { samples, rate: voice.rate };
  }

  private voiceFor(player: number, rate: number): Voice {
    let voice = this.voices[player];
    if (!voice) {
      voice = { rate: Math.round(rate), blocks: new Map(), anchor: null };
      this.voices[player] = voice;
    }
    return voice;
  }

  /** Copy `pcm`, sampled at `rate`, in at `start` seconds of the song.
   *  Nearest-sample if the microphone's rate differs from the voice's, which
   *  only happens when a singer switches to a different device mid-song. */
  private write(voice: Voice, start: number, pcm: Float32Array, rate: number): void {
    const same = Math.round(rate) === voice.rate;
    const first = Math.round(start * voice.rate);
    const count = same ? pcm.length : Math.round((pcm.length * voice.rate) / rate);
    for (let i = 0; i < count; i += 1) {
      const at = first + i;
      if (at < 0) continue;
      const index = Math.floor(at / voice.rate);
      let block = voice.blocks.get(index);
      if (!block) {
        block = new Float32Array(voice.rate);
        voice.blocks.set(index, block);
      }
      const from = same ? i : Math.min(pcm.length - 1, Math.round((i * rate) / voice.rate));
      block[at - index * voice.rate] = pcm[from] as number;
    }
  }
}

/* ------------------------------- rendering ------------------------------ */

/** Root mean square over the parts that were sung: silence between lines
 *  would otherwise make every voice look quiet. */
function sungLevel(samples: Float32Array, rate: number): number {
  const window = Math.max(1, Math.round(rate * 0.05));
  let sum = 0;
  let count = 0;
  for (let start = 0; start < samples.length; start += window) {
    const end = Math.min(samples.length, start + window);
    let local = 0;
    for (let i = start; i < end; i += 1) local += (samples[i] as number) ** 2;
    if (local / (end - start) > 1e-5) {     // about -50 dBFS: somebody singing
      sum += local;
      count += end - start;
    }
  }
  return count > 0 ? Math.sqrt(sum / count) : 0;
}

function peakOf(samples: Float32Array): number {
  let peak = 0;
  for (const sample of samples) {
    const level = Math.abs(sample);
    if (level > peak) peak = level;
  }
  return peak;
}

/** Linear-interpolated copy of `samples` at another rate. */
export function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples;
  const out = new Float32Array(Math.round((samples.length * to) / from));
  const ratio = from / to;
  for (let i = 0; i < out.length; i += 1) {
    const position = i * ratio;
    const left = Math.floor(position);
    const right = Math.min(left + 1, samples.length - 1);
    const weight = position - left;
    out[i] = (samples[left] ?? 0) * (1 - weight) + (samples[right] ?? 0) * weight;
  }
  return out;
}

/** Headroom left at the top of every file: -1 dBFS. */
const CEILING = 0.89;

/**
 * 16-bit PCM WAV of `channels`, all the same length, scaled by `gain`.
 * Written straight into the file's bytes so a long song is not held twice.
 */
export function wav(channels: Float32Array[], rate: number, gain = 1): Blob {
  const length = channels[0]?.length ?? 0;
  const count = channels.length;
  const bytes = length * count * 2;
  const buffer = new ArrayBuffer(44 + bytes);
  const view = new DataView(buffer);
  const text = (offset: number, value: string): void => {
    for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + bytes, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);                       // PCM
  view.setUint16(22, count, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * count * 2, true);
  view.setUint16(32, count * 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, bytes, true);
  let offset = 44;
  for (let i = 0; i < length; i += 1) {
    for (const channel of channels) {
      const value = Math.max(-1, Math.min(1, (channel[i] ?? 0) * gain));
      view.setInt16(offset, value < 0 ? value * 0x8000 : value * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/** One voice alone, brought up to just under full scale: a microphone with
 *  automatic gain off records quietly, and a quiet file sounds like a bad one. */
export function voiceWav(samples: Float32Array, rate: number): Blob {
  const peak = peakOf(samples);
  return wav([samples], rate, peak > 0 ? CEILING / peak : 1);
}

/**
 * Every voice over the music. Each voice is brought to the music's loudness
 * (measured where it was sung), then the whole mix is scaled once so nothing
 * clips. The music sets the length and the rate.
 */
export function mixWav(
  music: Float32Array[],
  rate: number,
  voices: { samples: Float32Array; rate: number }[],
): Blob {
  const length = music[0]?.length ?? 0;
  const out = music.map((channel) => Float32Array.from(channel));
  const musicLevel = Math.max(...music.map((channel) => sungLevel(channel, rate)), 1e-4);
  for (const voice of voices) {
    const samples = resample(voice.samples, voice.rate, rate);
    const level = sungLevel(samples, rate);
    if (level === 0) continue;
    const gain = musicLevel / level;
    const end = Math.min(length, samples.length);
    for (const channel of out) {
      for (let i = 0; i < end; i += 1) channel[i] = (channel[i] as number) + (samples[i] as number) * gain;
    }
  }
  const peak = Math.max(...out.map(peakOf));
  return wav(out, rate, peak > CEILING ? CEILING / peak : 1);
}

/* ------------------------------- lining up ------------------------------ */

/**
 * How sure the alignment has to be before it moves anything: the best lag's
 * score in median absolute deviations above the median of all the lags.
 * Measured on a real take over AirPods: about 7. A take of pure noise
 * against the same song: about 4. Below this the take is left as recorded.
 */
export const ALIGN_CONFIDENCE = 6;

/** The lags searched, in seconds: a little early, up to a Bluetooth-sized late. */
const EARLIEST = -0.3;
const LATEST = 0.8;

/**
 * Where sounds start, in 10 ms frames: the rise in log loudness, falls
 * ignored. Singing along means starting the same syllables at the same
 * moments, whatever the voice or the pitch, so this is what lines up.
 */
/** Frames ignored after digital silence: 30 ms. */
const EDGE_FRAMES = 3;

export function onsetEnvelope(samples: Float32Array, rate: number): Float32Array {
  const frame = Math.max(1, Math.round(rate / 100));
  const frames = Math.floor(samples.length / frame);
  const out = new Float32Array(frames);
  let previous = 0;
  // Frames since the last one of digital silence. A take is exact zeros
  // where nothing was recorded, and the jump from that to a live microphone
  // is the loudest onset in the file — at a moment chosen by the skip key,
  // not by the song. So the first few frames after silence count for nothing.
  let sinceSilence = 0;
  for (let f = 0; f < frames; f += 1) {
    let sum = 0;
    for (let i = f * frame; i < (f + 1) * frame; i += 1) sum += (samples[i] as number) ** 2;
    const level = Math.log(Math.sqrt(sum / frame) + 1e-4);
    sinceSilence = sum === 0 ? 0 : sinceSilence + 1;
    out[f] = f === 0 || sinceSilence <= EDGE_FRAMES ? 0 : Math.max(0, level - previous);
    previous = level;
  }
  return out;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] as number : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

/** The best lag between two envelopes over frames [from, to) of `a`, in
 *  frames, and its score in median absolute deviations above the median. */
function bestLag(a: Float32Array, b: Float32Array, from: number, to: number): { lag: number; z: number } {
  const first = Math.round(EARLIEST * 100);
  const last = Math.round(LATEST * 100);
  const scores: number[] = [];
  for (let lag = first; lag <= last; lag += 1) {
    let sum = 0;
    // The take at t + lag against the reference at t.
    const start = Math.max(from - lag, 0, -lag);
    const end = Math.min(to - lag, b.length, a.length - lag);
    for (let t = start; t < end; t += 1) sum += (a[t + lag] as number) * (b[t] as number);
    scores.push(sum);
  }
  let best = 0;
  scores.forEach((score, index) => { if (score > (scores[best] as number)) best = index; });
  const middle = median(scores);
  const spread = median(scores.map((score) => Math.abs(score - middle))) || 1e-9;
  return { lag: best + first, z: ((scores[best] as number) - middle) / spread };
}

/** Two halves of a take must agree this closely, in 10 ms frames. */
const HALVES_AGREE = 4;

/**
 * How late `voice` is against `reference` (the original singer), in seconds,
 * or null when that cannot be told with confidence. Positive means the take
 * came in late — the usual case, since the singer hears the music only after
 * the headphones have had it. One number for the whole song: rushing or
 * dragging a phrase is the singer's, and stays in the file.
 *
 * Trusted only when the whole take scores at least `ALIGN_CONFIDENCE` and
 * the first and second halves of what was sung, measured on their own, both
 * land within 40 ms of it. Measured on a real take over AirPods: 290 ms,
 * scoring about 7, halves agreeing. A take of noise scores 3 to 5 and its
 * halves wander off in different directions.
 */
export function measureLag(
  voice: Float32Array, voiceRate: number,
  reference: Float32Array, referenceRate: number,
): number | null {
  const a = onsetEnvelope(voice, voiceRate);
  const b = onsetEnvelope(reference, referenceRate);
  const length = Math.min(a.length, b.length);
  // Around their means: a take that is noise all through has onsets
  // everywhere, and unremoved that bias scores whichever lag overlaps the
  // most of the song's busy stretches.
  for (const envelope of [a, b]) {
    let mean = 0;
    for (let i = 0; i < length; i += 1) mean += envelope[i] as number;
    mean /= length || 1;
    for (let i = 0; i < envelope.length; i += 1) envelope[i] = (envelope[i] as number) - mean;
  }
  // The frames anything was recorded in: silence in a take is exact zeros,
  // where the song was skipped or nobody was singing yet.
  const frame = Math.max(1, Math.round(voiceRate / 100));
  const sung: number[] = [];
  for (let i = 0; i < length; i += 1) {
    if ((voice[i * frame] ?? 0) !== 0 || (voice[i * frame + (frame >> 1)] ?? 0) !== 0) sung.push(i);
  }
  if (sung.length < 1000) return null;                    // under ten seconds of it
  const first = sung[0] as number;
  const last = sung[sung.length - 1] as number;
  const whole = bestLag(a, b, first, last + 1);
  if (whole.z < ALIGN_CONFIDENCE) return null;
  // Halved by what was recorded, not by the clock: a few seconds of intro
  // before a skip would otherwise make one half nearly all silence.
  const middle = sung[sung.length >> 1] as number;
  for (const half of [bestLag(a, b, first, middle), bestLag(a, b, middle, last + 1)]) {
    if (Math.abs(half.lag - whole.lag) > HALVES_AGREE) return null;
  }
  return whole.lag / 100;
}

/** `samples` moved `seconds` earlier (later, if negative), same length. */
export function shiftEarlier(samples: Float32Array, rate: number, seconds: number): Float32Array {
  const by = Math.round(seconds * rate);
  if (by === 0) return samples;
  const out = new Float32Array(samples.length);
  if (by > 0) out.set(samples.subarray(by));
  else out.set(samples.subarray(0, samples.length + by), -by);
  return out;
}

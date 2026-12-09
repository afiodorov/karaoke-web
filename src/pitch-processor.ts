// AudioWorklet pitch detector.
//
// Port of UltraStar Deluxe's URecord.pas: a 4096-sample window, a peak-volume
// gate, then Circular Average Magnitude Difference (CAMDF) against 49
// half-tone delays from C2 (65.4 Hz) to C6. The lowest difference wins.
//
// This file is loaded by URL into the audio render thread, not imported by the
// bundle. Keep it free of *runtime* imports so it survives bundling unchanged;
// `import type` is erased entirely and is safe.

/// <reference lib="webworker" />

import type { PcmMessage, PitchMessage } from './types';

const NUM_HALFTONES = 49;  // C2..C6, as in URecord.pas
const BUFFER_SIZE = 4096;  // power of two, so (i + delay) & mask works
const MASK = BUFFER_SIZE - 1;
const ANALYSE_EVERY = 8;   // render quanta (128 frames) between analyses
const GATE_SAMPLES = 1024; // window USDX measures peak volume over

declare const sampleRate: number;
declare const currentTime: number;
/** Samples per recorded chunk sent to the main thread: ~85 ms at 48 kHz, few
 *  enough messages to be free, short enough that a pause loses little. */
const PCM_CHUNK = 4096;
declare const registerProcessor: (name: string, ctor: typeof AudioWorkletProcessor) => void;
declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
  abstract process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

class PitchProcessor extends AudioWorkletProcessor {
  private readonly ring = new Float32Array(BUFFER_SIZE);
  private readonly window = new Float32Array(BUFFER_SIZE);
  private readonly delays = new Int32Array(NUM_HALFTONES);
  private writeIndex = 0;
  private quanta = 0;
  private threshold = 0.05; // IThresholdVals[0] in UIni.pas
  /** The take, when one is being recorded: raw input, batched. */
  private recording = false;
  private pcm = new Float32Array(PCM_CHUNK);
  private pcmLength = 0;
  /** Context time of the first sample in `pcm`. */
  private pcmAt = 0;

  constructor() {
    super();
    for (let i = 0; i < NUM_HALFTONES; i++) {
      const frequency = 440 * Math.pow(2, (i - 33) / 12);
      this.delays[i] = Math.round(sampleRate / frequency);
    }
    this.port.onmessage = (event: MessageEvent<{ threshold?: number; record?: boolean }>) => {
      if (typeof event.data.threshold === 'number') this.threshold = event.data.threshold;
      if (typeof event.data.record === 'boolean') {
        this.recording = event.data.record;
        this.pcmLength = 0;
      }
    };
  }

  override process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    if (this.recording) this.keep(channel);

    for (let i = 0; i < channel.length; i++) {
      this.ring[this.writeIndex] = channel[i] as number;
      this.writeIndex = (this.writeIndex + 1) & MASK;
    }

    if (++this.quanta < ANALYSE_EVERY) return true;
    this.quanta = 0;

    // Copy the ring into oldest-to-newest order.
    const w = this.window;
    for (let i = 0; i < BUFFER_SIZE; i++) w[i] = this.ring[(this.writeIndex + i) & MASK] as number;

    // Volume gate, so background noise is not scored as singing.
    let maxVolume = 0;
    for (let i = 0; i < GATE_SAMPLES; i++) {
      const volume = Math.abs(w[i] as number);
      if (volume > maxVolume) maxVolume = volume;
    }
    if (maxVolume < this.threshold) {
      this.post({ valid: false, volume: maxVolume });
      return true;
    }

    let bestTone = -1;
    let bestValue = Infinity;
    for (let tone = 0; tone < NUM_HALFTONES; tone++) {
      const delay = this.delays[tone] as number;
      let sum = 0;
      for (let i = 0; i < BUFFER_SIZE; i++) {
        sum += Math.abs((w[(i + delay) & MASK] as number) - (w[i] as number));
      }
      if (sum <= bestValue) {
        bestValue = sum;
        bestTone = tone;
      }
    }

    if (bestTone < 0) {
      // Only reachable if the window held a NaN, which no comparison matches.
      this.post({ valid: false, volume: maxVolume });
      return true;
    }

    this.post({
      valid: true,
      volume: maxVolume,
      toneAbs: bestTone,
      tone: bestTone % 12,
    });
    return true;
  }

  /** Batch the raw input for the take. `currentTime` is the context time of
   *  this quantum's first sample, so a chunk knows exactly when it began. */
  private keep(channel: Float32Array): void {
    if (this.pcmLength === 0) this.pcmAt = currentTime;
    let from = 0;
    while (from < channel.length) {
      const room = PCM_CHUNK - this.pcmLength;
      const take = Math.min(room, channel.length - from);
      this.pcm.set(channel.subarray(from, from + take), this.pcmLength);
      this.pcmLength += take;
      from += take;
      if (this.pcmLength === PCM_CHUNK) {
        const message: PcmMessage = { pcm: this.pcm, at: this.pcmAt };
        this.port.postMessage(message, [this.pcm.buffer]);
        this.pcm = new Float32Array(PCM_CHUNK);
        this.pcmLength = 0;
        this.pcmAt = currentTime + from / sampleRate;
      }
    }
  }

  /** Typed so a renamed or dropped field fails the build, not the song. */
  private post(message: PitchMessage): void {
    this.port.postMessage(message);
  }
}

registerProcessor('pitch-processor', PitchProcessor);

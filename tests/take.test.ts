// The take: microphone chunks placed on the song's timeline.

import { describe, expect, it } from 'vitest';
import { REANCHOR, Take, measureLag, mixWav, resample, shiftEarlier, voiceWav, wav } from '../src/take';
import type { SongClock } from '../src/take';

const RATE = 1000;          // small, so a second is 1000 samples
const CHUNK = 100;

/** A microphone and a song, both under the test's control. */
function rig(delay = 0) {
  const clock: SongClock = { time: 0, playing: true };
  const take = new Take(() => clock, () => delay);
  let micTime = 50;          // the microphone's context started long ago
  /** Sing `value` for one chunk while the song moves on with it. */
  const sing = (value: number, player = 0): void => {
    const pcm = new Float32Array(CHUNK).fill(value);
    const at = micTime;
    micTime += CHUNK / RATE;
    clock.time += CHUNK / RATE;
    // Arrives once the chunk is over, as from the worklet.
    take.push(player, pcm, at, micTime, RATE);
  };
  const arriveLate = (value: number, late: number): void => {
    const pcm = new Float32Array(CHUNK).fill(value);
    const at = micTime;
    micTime += CHUNK / RATE;
    clock.time += CHUNK / RATE;
    // The song clock read a little off: the anchor should not move.
    clock.time += late;
    take.push(0, pcm, at, micTime, RATE);
    clock.time -= late;
  };
  return { clock, take, sing, arriveLate };
}

describe('the take', () => {
  it('places what was sung at the song time it was sung', () => {
    const { clock, take, sing } = rig();
    clock.time = 2;
    sing(0.5);
    const voice = take.voice(0);
    expect(voice?.rate).toBe(RATE);
    // The chunk covers 2.0 s to 2.1 s of the song.
    expect(voice?.samples[1999]).toBe(0);
    expect(voice?.samples[2000]).toBe(0.5);
    expect(voice?.samples[2099]).toBe(0.5);
    expect(voice?.samples[2100]).toBe(0);
  });

  it('moves it earlier by the microphone delay', () => {
    const { clock, take, sing } = rig(0.25);
    clock.time = 2;
    sing(0.5);
    expect(take.voice(0)?.samples[1749]).toBe(0);
    expect(take.voice(0)?.samples[1750]).toBe(0.5);
  });

  it('records nothing while paused', () => {
    const { clock, take, sing } = rig();
    clock.playing = false;
    sing(0.5);
    expect(take.voice(0)).toBeNull();
    expect(take.singers).toEqual([]);
  });

  it('keeps chunks back to back through clock jitter', () => {
    const { take, sing, arriveLate } = rig();
    sing(0.125);
    arriveLate(0.25, REANCHOR / 2);
    arriveLate(0.375, -REANCHOR / 2);
    const samples = take.voice(0)?.samples ?? new Float32Array();
    expect(samples[99]).toBe(0.125);
    expect(samples[100]).toBe(0.25);
    expect(samples[199]).toBe(0.25);
    expect(samples[200]).toBe(0.375);
  });

  it('sings over a line again after a rewind', () => {
    const { clock, take, sing } = rig();
    clock.time = 1;
    sing(0.125);
    sing(0.125);
    clock.time = 1;            // ← back to the line
    sing(0.875);
    const samples = take.voice(0)?.samples ?? new Float32Array();
    expect(samples[1000]).toBe(0.875);
    expect(samples[1099]).toBe(0.875);
    expect(samples[1100]).toBe(0.125);   // the old take where the new one has not reached
  });

  it('keeps each singer apart', () => {
    const { take, sing } = rig();
    sing(0.125, 0);
    sing(0.25, 1);
    expect(take.singers).toEqual([0, 1]);
    expect(take.voice(1)?.samples[150]).toBe(0.25);
  });

  it('drops what would land before the song started', () => {
    const { clock, take, sing } = rig(0.05);
    clock.time = 0;
    sing(0.5);
    const samples = take.voice(0)?.samples ?? new Float32Array();
    expect(samples[0]).toBe(0.5);
    expect(samples[50]).toBe(0);
  });
});

describe('the files', () => {
  it('writes a 16-bit PCM WAV with the right header', async () => {
    const blob = wav([new Float32Array([0, 1, -1])], 44_100);
    const view = new DataView(await blob.arrayBuffer());
    expect(blob.size).toBe(44 + 6);
    expect(view.getUint32(24, true)).toBe(44_100);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getInt16(46, true)).toBe(0x7fff);
    expect(view.getInt16(48, true)).toBe(-0x8000);
  });

  it('brings a quiet voice up to just under full scale', async () => {
    const blob = voiceWav(new Float32Array([0, 0.1, -0.05]), RATE);
    const view = new DataView(await blob.arrayBuffer());
    expect(view.getInt16(46, true) / 0x7fff).toBeCloseTo(0.89, 2);
  });

  it('mixes the voice over the music without clipping', async () => {
    const music = [new Float32Array(RATE).fill(0.8), new Float32Array(RATE).fill(0.8)];
    const voice = { samples: new Float32Array(RATE).fill(0.01), rate: RATE };
    const blob = mixWav(music, RATE, [voice]);
    const view = new DataView(await blob.arrayBuffer());
    expect(blob.size).toBe(44 + RATE * 2 * 2);
    // Voice brought to the music's level, then the sum scaled under the ceiling.
    expect(view.getInt16(44, true) / 0x7fff).toBeCloseTo(0.89, 2);
  });

  it('resamples to the music rate', () => {
    const out = resample(new Float32Array([0, 1]), 1, 2);
    expect(Array.from(out)).toEqual([0, 0.5, 1, 1]);
  });
});

/** Syllables: tone bursts at seeded random moments, the same moments for the
 *  singer and the original, each at their own pitch. */
function syllables(seconds: number, rate: number, late: number, pitch: number, seed = 7): Float32Array {
  const out = new Float32Array(seconds * rate);
  let state = seed;
  const random = (): number => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state / 2 ** 31;
  };
  for (let t = 1; t < seconds - 2; t += 0.25 + random() * 0.5) {
    const start = Math.round((t + late) * rate);
    const length = Math.round((0.1 + random() * 0.15) * rate);
    for (let i = 0; i < length && start + i < out.length; i += 1) {
      if (start + i >= 0) out[start + i] = 0.3 * Math.sin((2 * Math.PI * pitch * i) / rate);
    }
  }
  // A live microphone is never exactly silent.
  for (let i = 0; i < out.length; i += 1) out[i] = (out[i] as number) + (random() - 0.5) * 0.002;
  return out;
}

describe('lining the take up with the song', () => {
  const reference = syllables(60, 8000, 0, 300);

  it('finds a singer who came in late, as over Bluetooth headphones', () => {
    const lag = measureLag(syllables(60, 44_100, 0.25, 180), 44_100, reference, 8000);
    expect(lag).not.toBeNull();
    expect(lag as number).toBeCloseTo(0.25, 1);
  });

  it('finds one who came in early', () => {
    expect(measureLag(syllables(60, 44_100, -0.12, 180), 44_100, reference, 8000) as number).toBeCloseTo(-0.12, 1);
  });

  it('leaves a take of noise alone', () => {
    let state = 3;
    const noise = new Float32Array(60 * 44_100).map(() => {
      state = (state * 1103515245 + 12345) % 2 ** 31;
      return (state / 2 ** 31 - 0.5) * 0.02;
    });
    expect(measureLag(noise, 44_100, reference, 8000)).toBeNull();
  });

  it('will not guess from a few seconds', () => {
    const short = syllables(60, 44_100, 0.25, 180);
    short.fill(0, 5 * 44_100);
    expect(measureLag(short, 44_100, reference, 8000)).toBeNull();
  });

  it('moves samples earlier, or later, keeping the length', () => {
    const samples = new Float32Array([1, 2, 3, 4]);
    expect(Array.from(shiftEarlier(samples, 1, 1))).toEqual([2, 3, 4, 0]);
    expect(Array.from(shiftEarlier(samples, 1, -1))).toEqual([0, 1, 2, 3]);
  });
});

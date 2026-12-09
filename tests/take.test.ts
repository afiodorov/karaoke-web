// The take: microphone chunks placed on the song's timeline.

import { describe, expect, it } from 'vitest';
import { REANCHOR, Take, mixWav, resample, voiceWav, wav } from '../src/take';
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

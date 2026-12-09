// Finding the test clicks in what the microphone heard.

import { describe, expect, it } from 'vitest';
import { AGREE, CLICK_TIMES, MIN_GAP, LATEST, clickTrack, findClicks } from '../src/clicks';

const RATE = 48_000;

/** The clicks as a microphone would hear them: late, quieter, with an echo
 *  off the walls and a room that is never silent. */
function heard(late: number, options: { gain?: number; noise?: number; jitter?: number[] } = {}): Float32Array {
  const { gain = 0.2, noise = 0.002, jitter = [] } = options;
  const track = clickTrack(RATE);
  const out = new Float32Array(track.length);
  let state = 9;
  for (let i = 0; i < out.length; i += 1) {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    out[i] = (state / 2 ** 31 - 0.5) * 2 * noise;
  }
  CLICK_TIMES.forEach((time, k) => {
    const shift = Math.round((late + (jitter[k] ?? 0)) * RATE);
    const echo = Math.round(0.012 * RATE);
    for (let i = Math.round(time * RATE); i < Math.round((time + 0.02) * RATE); i += 1) {
      const value = (track[i] ?? 0) * gain;
      const at = i + shift;
      if (at < out.length) out[at] = (out[at] as number) + value;
      if (at + echo < out.length) out[at + echo] = (out[at + echo] as number) + value * 0.6;
    }
  });
  return out;
}

describe('the click test', () => {
  it('spaces the clicks wider than any delay it looks for', () => {
    expect(MIN_GAP).toBeGreaterThan(LATEST);
    for (let k = 1; k < CLICK_TIMES.length; k += 1) {
      expect((CLICK_TIMES[k] as number) - (CLICK_TIMES[k - 1] as number)).toBeGreaterThanOrEqual(MIN_GAP);
    }
  });

  it('measures a Bluetooth-sized delay to the millisecond', () => {
    const result = findClicks(heard(0.165), RATE);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.delay).toBeCloseTo(0.165, 3);
  });

  it('measures laptop speakers just as well', () => {
    const result = findClicks(heard(0.012), RATE);
    expect(result.ok && result.delay).toBeCloseTo(0.012, 3);
  });

  it('times the direct sound, not the echo after it', () => {
    const result = findClicks(heard(0.2, { gain: 0.05 }), RATE);
    expect(result.ok && result.delay).toBeCloseTo(0.2, 3);
  });

  it('says so when the clicks were not heard', () => {
    expect(findClicks(heard(0.165, { gain: 0.001, noise: 0.01 }), RATE)).toMatchObject({ ok: false, why: 'quiet' });
    expect(findClicks(new Float32Array(10 * RATE), RATE)).toMatchObject({ ok: false, why: 'quiet' });
  });

  it('will not average clicks that came back at different times', () => {
    const jitter = [0, 0.1, 0, 0.1, 0, 0.1, 0];
    expect(findClicks(heard(0.165, { jitter }), RATE)).toMatchObject({ ok: false, why: 'disagree' });
  });

  it('forgives a little wobble', () => {
    const jitter = [0, AGREE / 2, -AGREE / 2, 0, 0.005, -0.005, 0];
    const result = findClicks(heard(0.165, { jitter }), RATE);
    expect(result.ok && result.delay).toBeCloseTo(0.165, 2);
  });
});

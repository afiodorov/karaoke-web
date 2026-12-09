/**
 * Measuring the delay by ear — the computer's ear: play clicks, and listen
 * for them coming back through the microphone.
 *
 * What comes back is exactly the delay a singer adds: the time for the music
 * to come out of the speakers (or the earbud — hold it against the mic: the
 * Bluetooth delay happens before the sound leaves it) plus the time for the
 * microphone to deliver what it heard. The test plays and records through the
 * same path a song does (see `measureDelay` in main.ts), so it measures what a
 * song will have.
 *
 * Why clicks and not the singing: a song repeats itself every syllable, and
 * matching a singer against it was as happy one syllable off as in time. The
 * clicks are uneven and at least `MIN_GAP` apart, longer than any delay
 * searched, so one can never be taken for the next.
 */

/** When each click plays, in seconds from the start of the test. Uneven, so
 *  nothing about the pattern repeats. */
export const CLICK_TIMES = [0.5, 1.6, 2.55, 3.75, 4.7, 5.95, 6.9];

/** The latest a click may come back and still be found. Bluetooth is
 *  ~150–300 ms; this leaves room for a slow one. */
export const LATEST = 0.8;

/** Clicks are never closer than this, so each window holds one. */
export const MIN_GAP = 0.9;

/** How long the test runs: the last click, and time for it to come back. */
export const TEST_LENGTH = (CLICK_TIMES[CLICK_TIMES.length - 1] as number) + LATEST + 0.4;

/** A click: 15 ms of noise, sharp at the front, so its arrival is a clear edge
 *  however the room or the earbud colours it. */
const CLICK_LENGTH = 0.015;

/** The test track: silence and clicks, at `rate`. */
export function clickTrack(rate: number, seed = 1): Float32Array<ArrayBuffer> {
  const out = new Float32Array(Math.ceil(TEST_LENGTH * rate));
  let state = seed;
  for (const time of CLICK_TIMES) {
    const start = Math.round(time * rate);
    const length = Math.round(CLICK_LENGTH * rate);
    for (let i = 0; i < length; i += 1) {
      state = (state * 1103515245 + 12345) % 2 ** 31;
      const noise = state / 2 ** 31 * 2 - 1;
      out[start + i] = 0.9 * noise * (1 - i / length);
    }
  }
  return out;
}

/** A click is heard when its loudest millisecond is this much over the
 *  window's quiet part: 20 dB. */
const HEARD = 10;

/** Every click heard must come back within this of the middle one. */
export const AGREE = 0.02;

export type ClickResult =
  | { ok: true; delay: number; lags: number[] }
  | { ok: false; why: 'quiet'; heard: number }
  | { ok: false; why: 'disagree'; lags: number[] };

/**
 * Find each click in what the microphone recorded, placed on the test's
 * timeline as a take places a song (`Take`, with no delay of its own), and
 * say how late they came back.
 *
 * A click's arrival is the first millisecond that reaches half the loudest
 * one in its window — the direct sound, not the reflections after it.
 */
export function findClicks(samples: Float32Array, rate: number, times = CLICK_TIMES): ClickResult {
  const frame = Math.max(1, Math.round(rate / 1000));
  const level = (from: number): number => {
    let peak = 0;
    for (let i = from; i < from + frame && i < samples.length; i += 1) {
      const value = Math.abs(samples[i] ?? 0);
      if (value > peak) peak = value;
    }
    return peak;
  };
  const lags: number[] = [];
  for (const time of times) {
    // From a little before the click (a microphone could in principle be
    // placed early by a few ms) to the latest it may come back.
    const first = Math.max(0, Math.round((time - 0.02) * rate));
    const last = Math.round((time + LATEST) * rate);
    const levels: number[] = [];
    for (let at = first; at < last; at += frame) levels.push(level(at));
    const loudest = Math.max(0, ...levels);
    const quiet = [...levels].sort((a, b) => a - b)[Math.floor(levels.length / 2)] ?? 0;
    if (loudest === 0 || loudest < HEARD * Math.max(quiet, 1e-6)) continue;
    const arrival = levels.findIndex((value) => value >= loudest / 2);
    lags.push((first + arrival * frame) / rate - time);
  }
  // Most of them, or the room was louder than the clicks.
  if (lags.length < times.length - 1) return { ok: false, why: 'quiet', heard: lags.length };
  const sorted = [...lags].sort((a, b) => a - b);
  const middle = sorted[sorted.length >> 1] as number;
  if (sorted.some((lag) => Math.abs(lag - middle) > AGREE)) return { ok: false, why: 'disagree', lags };
  return { ok: true, delay: middle, lags };
}

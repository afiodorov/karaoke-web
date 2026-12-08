// What a chart asks for against what a singer can reach.

import { describe, expect, it } from 'vitest';
import { CHART_MIDDLE_C, reach, singable, spanOf } from '../src/range';

/** A3 is MIDI 57, C4 is 60, C5 is 72. */
const baritone = { low: 45, high: 64 };   // A2 to E4

describe('fitting a song to a voice', () => {
  it('fits a song that sits inside the range', () => {
    expect(reach({ low: 50, high: 60 }, baritone)).toEqual({ octaves: 0, strain: 0 });
    expect(singable({ low: 50, high: 60 }, baritone, 0)).toBe(true);
  });

  it('measures how far out of reach the top is', () => {
    expect(reach({ low: 50, high: 67 }, baritone).strain).toBe(3);
    expect(singable({ low: 50, high: 67 }, baritone, 2)).toBe(false);
    expect(singable({ low: 50, high: 67 }, baritone, 3)).toBe(true);
  });

  it('measures the bottom the same way', () => {
    expect(reach({ low: 42, high: 60 }, baritone).strain).toBe(3);
  });

  it('counts the worse end, not the two ends added up', () => {
    // A semitone under at the bottom and a semitone over at the top is a
    // semitone out of reach, not two.
    expect(reach({ low: 44, high: 65 }, baritone).strain).toBe(1);
    expect(singable({ low: 44, high: 65 }, baritone, 1)).toBe(true);
  });

  it('leaves a song where it is when it already fits', () => {
    expect(reach({ low: 50, high: 60 }, baritone, true).octaves).toBe(0);
  });

  it('drops a song an octave to bring it into reach', () => {
    // C5-E5 is a fifth above this voice, and an octave down lands in it.
    expect(reach({ low: 72, high: 76 }, baritone, true)).toEqual({ octaves: -1, strain: 0 });
    expect(singable({ low: 72, high: 76 }, baritone, 0, true)).toBe(true);
    expect(singable({ low: 72, high: 76 }, baritone, 0, false)).toBe(false);
  });

  it('lifts a song an octave when it is too low', () => {
    expect(reach({ low: 36, high: 40 }, baritone, true)).toEqual({ octaves: 1, strain: 0 });
  });

  it('cannot fix a song wider than the voice', () => {
    // Two octaves of song, nineteen semitones of singer: no shift helps.
    const wide = { low: 48, high: 72 };
    expect(reach(wide, baritone, true).strain).toBeGreaterThan(0);
    expect(singable(wide, baritone, 2, true)).toBe(false);
  });

  it('takes an open end as no limit', () => {
    const noCeiling = { low: 45, high: Number.POSITIVE_INFINITY };
    expect(reach({ low: 50, high: 90 }, noCeiling).strain).toBe(0);
    const noFloor = { low: Number.NEGATIVE_INFINITY, high: 64 };
    expect(reach({ low: 20, high: 60 }, noFloor).strain).toBe(0);
  });

  it('reads a chart tone as MIDI', () => {
    // Chart tone 0 is middle C, and the cards name it C4.
    expect(spanOf({ minTone: 0, maxTone: 12 })).toEqual({ low: 60, high: 72 });
    expect(CHART_MIDDLE_C).toBe(60);
  });
});

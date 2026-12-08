/**
 * Matching what a chart asks for against what a singer can reach.
 *
 * The scorer folds every sung pitch into the target note's octave, so a line
 * sung an octave below the recording scores exactly the same — see
 * `scorer.ts`, "Fold the sung pitch class into the target note's octave".
 * That is why `octaves` is here: a song written out of somebody's reach is
 * often not out of their reach at all, and saying so is more useful than
 * hiding it.
 *
 * Everything in this file is MIDI numbers. Middle C is 60.
 */

/** UltraStar writes note 0 as middle C, so a chart tone is MIDI minus this. */
export const CHART_MIDDLE_C = 60;

/** The notes somebody is happy singing. Either end may be left open. */
export interface Voice {
  low: number;
  high: number;
}

/** The lowest and highest note a chart asks for. */
export interface Span {
  low: number;
  high: number;
}

export interface Reach {
  /** Octaves to move the song by for the best fit: 0 as written, −1 to sing
   *  the whole thing an octave down. */
  octaves: number;
  /** Semitones out of reach at whichever end is worse, after that move.
   *  0 means it fits. */
  strain: number;
}

/** Octave shifts worth considering. Past two nobody is singing it anyway. */
const SHIFTS = [0, -1, 1, -2, 2];

/** A song's span, from the manifest's chart tones. */
export function spanOf(song: { minTone: number; maxTone: number }): Span {
  return { low: song.minTone + CHART_MIDDLE_C, high: song.maxTone + CHART_MIDDLE_C };
}

/**
 * How well a song sits in a voice, and where it sits best.
 *
 * Strain is the worse end, not the two ends added up: a semitone short at the
 * bottom and a semitone over at the top is a semitone out of reach, not two.
 * Ties go to the smallest shift, so a song that already fits is never
 * reported as needing an octave.
 */
export function reach(song: Span, voice: Voice, octaves = false): Reach {
  let best: Reach = { octaves: 0, strain: Number.POSITIVE_INFINITY };
  for (const shift of octaves ? SHIFTS : [0]) {
    const low = song.low + shift * 12;
    const high = song.high + shift * 12;
    const strain = Math.max(0, voice.low - low, high - voice.high);
    if (strain < best.strain) best = { octaves: shift, strain };
  }
  return best;
}

/** Can this voice sing this song, give or take `slack` semitones at each end? */
export function singable(song: Span, voice: Voice, slack: number, octaves = false): boolean {
  return reach(song, voice, octaves).strain <= slack;
}

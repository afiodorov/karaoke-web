import { describe, expect, it } from 'vitest';
import { Shuffle, mainArtist, ordered } from '../src/order';

const songs = [
  { id: '1', artist: 'ABBA' }, { id: '2', artist: 'ABBA' },
  { id: '3', artist: 'Beck' },
  { id: '4', artist: 'Cher' }, { id: '5', artist: 'Cher feat. Someone' },
];
const ids = (list: { id: string }[]): string[] => list.map((song) => song.id);
const base = { shuffle: false, reverse: false, byArtist: false };

describe('ordered', () => {
  it('keeps the library order for A–Z and reverses it for Z–A', () => {
    expect(ids(ordered(songs, base, new Shuffle()))).toEqual(['1', '2', '3', '4', '5']);
    expect(ids(ordered(songs, { ...base, reverse: true }, new Shuffle()))).toEqual(['5', '4', '3', '2', '1']);
  });

  it('groups by main artist, one-song artists last', () => {
    expect(ids(ordered(songs, { ...base, byArtist: true }, new Shuffle()))).toEqual(['1', '2', '4', '5', '3']);
    expect(ids(ordered(songs, { ...base, byArtist: true, reverse: true }, new Shuffle()))).toEqual(['5', '4', '2', '1', '3']);
  });

  it('shuffles the same way until dealt again, groups kept together', () => {
    const shuffle = new Shuffle();
    const once = ids(ordered(songs, { ...base, shuffle: true, byArtist: true }, shuffle));
    expect(ids(ordered(songs, { ...base, shuffle: true, byArtist: true }, shuffle))).toEqual(once);
    expect(once.at(-1)).toBe('3');
    expect(Math.abs(once.indexOf('1') - once.indexOf('2'))).toBe(1);
  });

  it('folds feat. into the main artist', () => {
    expect(mainArtist({ artist: 'Enrique Iglesias feat. Wisin' })).toBe('Enrique Iglesias');
    expect(mainArtist({ artist: 'Simon & Garfunkel' })).toBe('Simon & Garfunkel');
  });
});

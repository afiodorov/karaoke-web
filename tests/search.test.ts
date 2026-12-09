import { describe, expect, it } from 'vitest';
import { matches } from '../src/search';

const song = (artist: string, title: string, language = 'English') => ({ artist, title, language });
const lp = song('LP', 'Lost On You');
const alpha = song('Alpha Blondy', 'Jerusalem', 'French');
const help = song('The Beatles', 'Help!');
const aha = song('a-ha', 'Take On Me');

describe('search', () => {
  it('matches anything when empty', () => {
    expect(matches(lp, '')).toBe(true);
  });

  it('looks everywhere for plain words', () => {
    expect(matches(lp, 'lp')).toBe(true);
    expect(matches(alpha, 'lp')).toBe(true);
    expect(matches(help, 'lp')).toBe(true);
    expect(matches(alpha, 'french')).toBe(true);
  });

  it('reads the part before a dash as the artist', () => {
    for (const term of ['lp -', 'lp - ', 'lp  -']) {
      expect(matches(lp, term.trim())).toBe(true);
      expect(matches(alpha, term.trim())).toBe(false);
      expect(matches(help, term.trim())).toBe(false);
    }
  });

  it('needs the artist part to be whole words', () => {
    expect(matches(help, 'beatles -')).toBe(true);
    expect(matches(help, 'the beatles -')).toBe(true);
    expect(matches(help, 'the beat -')).toBe(false);
    expect(matches(song('LPS', 'Disko'), 'lp -')).toBe(false);
    expect(matches(help, 'eatles -')).toBe(false);
  });

  it('reads the part after the dash as the title', () => {
    expect(matches(lp, 'lp - lost')).toBe(true);
    expect(matches(lp, 'lp - help')).toBe(false);
    expect(matches(help, '- help')).toBe(true);
    expect(matches(lp, '- lp')).toBe(false);
  });

  it('leaves hyphenated names as plain words', () => {
    expect(matches(aha, 'a-ha')).toBe(true);
    expect(matches(aha, 'a-ha - take')).toBe(true);
    expect(matches(aha, 'a-ha - help')).toBe(false);
  });

  it('takes regex characters literally', () => {
    expect(matches(help, 'help!')).toBe(true);
    expect(matches(song('P!nk', 'Try'), 'p!nk -')).toBe(true);
    expect(matches(lp, '( -')).toBe(false);
  });
});

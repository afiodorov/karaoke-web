/**
 * The song list's search box.
 *
 * Plain words are looked for anywhere in "artist title language". A spaced
 * dash splits the search the way song names are written, "Artist - Title":
 * the part before it is the artist only, and the part after it, if any, the
 * title only. So "lp -" finds LP's songs and not every title with "lp" in it,
 * and "lp - lost" finds LP's Lost On You. The dash must have a space before it
 * so that names like a-ha and Jay-Z still search as plain words.
 *
 * The artist part must be whole words of the artist's name: "lp" is LP, not
 * Alpha Blondy or LPS; "beatles" still finds The Beatles.
 */

export interface Searchable {
  artist: string;
  title: string;
  language: string;
}

/** A dash at the start or with whitespace before it, and whitespace or the end after it. */
const SPLIT = /(?:^|\s)-(?:\s|$)/;

/** Takes the search box trimmed and lowercased. */
export function matches(song: Searchable, term: string): boolean {
  if (!term) return true;
  const split = SPLIT.exec(term);
  if (!split) return `${song.artist} ${song.title} ${song.language}`.toLowerCase().includes(term);
  const artist = term.slice(0, split.index).trim();
  const title = term.slice(split.index + split[0].length).trim();
  if (artist && !hasWords(song.artist.toLowerCase(), artist)) return false;
  return !title || song.title.toLowerCase().includes(title);
}

function hasWords(text: string, part: string): boolean {
  const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(text);
}

/**
 * The languages a song counts as, as the chips spell them: "Russian
 * (romanized)" and "Russian" are one language, and a song tagged
 * "Spanish, English" belongs under both chips. The library writes these by
 * hand, so there is no list to match against — whatever is there, cleaned up.
 */
export function languagesOf(song: { language: string }): string[] {
  return song.language
    .split(',')
    .map((name) => name.replace(/\(.*?\)/g, '').trim())
    .filter((name) => name.length > 0);
}

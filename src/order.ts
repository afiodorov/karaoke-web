/**
 * The order a song list is shown in — A–Z, Z–A or shuffled, and grouped by
 * artist or not — shared by the TV's grid and the phone's list.
 */

export interface Order {
  shuffle: boolean;
  /** Z–A rather than A–Z; ignored while shuffled. */
  reverse: boolean;
  byArtist: boolean;
}

interface Listed {
  id: string;
  artist: string;
}

export function loadOrder(key: string): Order {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, unknown>;
    return { shuffle: saved.shuffle === true, reverse: saved.reverse === true, byArtist: saved.byArtist === true };
  } catch {
    return { shuffle: false, reverse: false, byArtist: false };
  }
}

export function saveOrder(key: string, order: Order): void {
  try {
    localStorage.setItem(key, JSON.stringify(order));
  } catch { /* a full or disabled store: it lasts this visit */ }
}

/**
 * A random place for every song and every artist, drawn on first use and
 * again only after `deal`, so searching and filtering do not reshuffle what
 * is already on screen.
 */
export class Shuffle {
  private ranks = new Map<string, number>();

  deal(): void {
    this.ranks.clear();
  }

  rank(key: string): number {
    let rank = this.ranks.get(key);
    if (rank === undefined) {
      rank = Math.random();
      this.ranks.set(key, rank);
    }
    return rank;
  }
}

/** Whose song it is, for grouping: "Enrique Iglesias feat. Wisin" is
 *  Enrique Iglesias's. */
export function mainArtist(song: { artist: string }): string {
  return song.artist.trim().replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/i, '');
}

/** One artist however the library spells them: "ABBA" and "Abba" are one. */
export function artistKey(song: { artist: string }): string {
  return mainArtist(song).toLowerCase();
}

/** How many of these songs each artist has. */
export function artistCounts(list: readonly { artist: string }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const song of list) counts.set(artistKey(song), (counts.get(artistKey(song)) ?? 0) + 1);
  return counts;
}

/**
 * The songs in the order to show them. The library comes A–Z by artist and
 * title, and the sort is stable, so A–Z needs no comparing. Grouped, an artist
 * with one song here would be a heading over a single song — most of this
 * library — so those all go together at the end.
 */
export function ordered<T extends Listed>(songs: readonly T[], order: Order, shuffle: Shuffle): T[] {
  const backwards = !order.shuffle && order.reverse;
  const list = backwards ? [...songs].reverse() : [...songs];
  if (!order.byArtist) {
    return order.shuffle ? list.sort((a, b) => shuffle.rank(a.id) - shuffle.rank(b.id)) : list;
  }
  const counts = artistCounts(list);
  const solo = (song: T): number => ((counts.get(artistKey(song)) ?? 0) < 2 ? 1 : 0);
  return list.sort((a, b) => {
    const lone = solo(a) - solo(b);
    if (lone !== 0) return lone;
    const [ka, kb] = [artistKey(a), artistKey(b)];
    if (!solo(a) && ka !== kb) {
      if (order.shuffle) return shuffle.rank(`artist:${ka}`) - shuffle.rank(`artist:${kb}`);
      return backwards ? kb.localeCompare(ka) : ka.localeCompare(kb);
    }
    return order.shuffle ? shuffle.rank(a.id) - shuffle.rank(b.id) : 0;
  });
}

/** Whether a song sits in the "one song each" group once grouped. */
export function isSolo(song: { artist: string }, counts: Map<string, number>): boolean {
  return (counts.get(artistKey(song)) ?? 0) < 2;
}

// Parses every chart in the real library and asserts the engine could play it.
// Skips itself when no library is present, so the suite still runs elsewhere.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseChart } from '../src/parser';

const LIBRARY = process.env.SONGS ?? join(homedir(), 'songs');
const folders = existsSync(LIBRARY)
  ? readdirSync(LIBRARY).filter((name) => !name.startsWith('.') && statSync(join(LIBRARY, name)).isDirectory())
  : [];

describe.skipIf(folders.length === 0)('the song library', () => {
  it('has songs to test', () => {
    expect(folders.length).toBeGreaterThan(0);
  });

  it.each(folders)('%s parses into a playable chart', (folder) => {
    const dir = join(LIBRARY, folder);
    const txt = readdirSync(dir).find((file) => file.toLowerCase().endsWith('.txt'));
    expect(txt, 'has a .txt').toBeDefined();

    const chart = parseChart(readFileSync(join(dir, txt as string), 'utf8'));
    expect(chart.bpm, 'BPM').toBeGreaterThan(0);
    expect(chart.beatDuration, 'beat duration').toBeGreaterThan(0);
    expect(chart.lines.length, 'lines').toBeGreaterThan(0);
    expect(chart.scoreValue, 'scoreValue').toBeGreaterThan(0);
    expect(chart.headers.TITLE, 'title').toBeTruthy();
    expect(chart.duration, 'duration').toBeLessThan(900);
    expect(chart.lines.every((line) => line.notes.length > 0), 'no empty lines').toBe(true);

    // The staff auto-fits per line, so only per-line spans have to stay sane.
    const widest = Math.max(...chart.lines.map((line) => {
      const tones = line.notes.map((note) => note.tone);
      return Math.max(...tones) - Math.min(...tones);
    }));
    expect(widest, 'widest line, in semitones').toBeLessThanOrEqual(24);
  });
});

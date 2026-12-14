// A folder on the visitor's disk, read into the rows songs.json holds.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { chartOf, decodeChart, loadLocal, localUrl, scanSong } from '../src/local';
import type { Manifest } from '../src/types';

const CHART = [
  '#TITLE:Halo', '#ARTIST:Beyoncé', '#LANGUAGE:English', '#MP3:halo.MP3', '#COVER:Halo [CO].jpg',
  '#VIDEO:halo.avi', '#BPM:120', '#GAP:1000',
  ': 0 4 5 Ha', '* 4 4 7 lo ', '- 10', 'F 12 2 0 oh', 'E',
].join('\n');

describe('scanSong', () => {
  const names = ['halo.txt', 'Halo.mp3', 'Halo [INSTR].mp3', 'Halo [CO].jpg', 'halo.avi'];

  it('reads a row out of a chart and the files beside it', () => {
    const row = scanSong('Beyoncé - Halo', names, 'halo.txt', CHART);
    expect(row).toMatchObject({
      id: 'Beyoncé - Halo', title: 'Halo', artist: 'Beyoncé', language: 'English',
      audio: 'Halo.mp3',                 // named in another case than it is on disk
      instrumental: 'Halo [INSTR].mp3',  // found beside the audio
      cover: 'Halo [CO].jpg', background: null,
      bpm: 120, gap: 1, noteCount: 3, goldenCount: 1, scoreValue: 12, minTone: 0, maxTone: 7,
    });
  });
  it('leaves out a video no browser plays', () => {
    expect(scanSong('x', names, 'halo.txt', CHART)).toMatchObject({ video: null });
    expect(scanSong('x', [...names, 'halo.mp4'], 'halo.txt', CHART.replace('halo.avi', 'halo.mp4')))
      .toMatchObject({ video: 'halo.mp4' });
  });
  it('never takes the backing track for the song', () => {
    const unnamed = CHART.replace('#MP3:halo.MP3\n', '');
    expect(scanSong('x', ['Halo [INSTR].mp3', 'Halo.mp3'], 'halo.txt', unnamed)).toMatchObject({ audio: 'Halo.mp3' });
  });
  it('says why a folder is not a song', () => {
    expect(scanSong('x', ['halo.txt'], 'halo.txt', CHART)).toBe('no audio');
    expect(scanSong('x', names, 'halo.txt', '#TITLE:Readme\nnot a chart')).toBe('no notes');
    expect(scanSong('x', names, 'halo.txt', CHART.replace('#BPM:120', '#BPM:0'))).toBe('bad BPM');
  });
});

describe('decodeChart', () => {
  it('reads UTF-8, and Windows-1252 where it is not', () => {
    expect(decodeChart(new TextEncoder().encode('Beyoncé').buffer as ArrayBuffer))
      .toEqual({ text: 'Beyoncé', recoded: false });
    expect(decodeChart(Uint8Array.from([0x42, 0x65, 0x79, 0x6f, 0x6e, 0x63, 0xe9]).buffer))
      .toEqual({ text: 'Beyoncé', recoded: true });
  });
});

describe('loadLocal', () => {
  const file = (name: string, body = 'x'): File => new File([body], name);

  it('finds the songs in a folder, however deep, and nothing else', async () => {
    const songs = await loadLocal([
      { dir: 'Pop/Beyoncé - Halo', file: file('halo.txt', CHART) },
      { dir: 'Pop/Beyoncé - Halo', file: file('Halo.mp3') },
      { dir: 'Pop/Beyoncé - Halo', file: file('._halo.txt', 'junk') },
      { dir: 'Pop/.work/Half - Done', file: file('half.txt', CHART) },
      { dir: 'Pop/.work/Half - Done', file: file('Halo.mp3') },
      { dir: 'Notes', file: file('readme.txt', 'hello') },
      { dir: '', file: file('cover.jpg') },
    ], 'Songs', () => {});
    expect(songs.map((song) => song.id)).toEqual(['Pop/Beyoncé - Halo']);
    expect(chartOf(['b.txt', 'a.TXT', 'a.mp3'])).toBe('a.TXT');
  });

  it('keeps the library it has when the next folder has no songs', async () => {
    const make = URL.createObjectURL;
    URL.createObjectURL = () => 'blob:one';
    try {
      await loadLocal([
        { dir: 'A - B', file: file('a.txt', CHART) }, { dir: 'A - B', file: file('Halo.mp3') },
      ], 'Songs', () => {});
      expect(await loadLocal([{ dir: 'Photos', file: file('a.jpg') }], 'Photos', () => {})).toEqual([]);
      expect(localUrl('A - B', 'Halo.mp3')).toBe('blob:one');
      expect(localUrl('A - B', 'missing.mp3')).toBeNull();
      expect(localUrl('Hosted - Song', 'song.mp3')).toBeNull();
    } finally {
      URL.createObjectURL = make;
    }
  });
});

// The browser's scan against the server's, over every song in the real
// library. Skips itself when there is none.
const LIBRARY = process.env.SONGS ?? join(homedir(), 'songs');
const folders = existsSync(LIBRARY)
  ? readdirSync(LIBRARY).filter((name) => !name.startsWith('.') && statSync(join(LIBRARY, name)).isDirectory())
  : [];

describe.skipIf(folders.length === 0)('against scan_songs.py', () => {
  it('builds the same row for every song in the library', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'sing-scan-')), 'songs.json');
    execFileSync('python3', ['-I', 'scripts/scan_songs.py', LIBRARY, out],
      { env: { ...process.env, SONG_OVERRIDES: '/nonexistent' }, stdio: 'pipe' });
    const manifest = JSON.parse(readFileSync(out, 'utf8')) as Manifest;
    const playable = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv']);
    for (const theirs of manifest.songs) {
      const names = readdirSync(join(LIBRARY, theirs.id));
      const txt = chartOf(names) as string;
      const bytes = readFileSync(join(LIBRARY, theirs.id, txt));
      const { text } = decodeChart(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
      const video = theirs.video && playable.has(theirs.video.slice(theirs.video.lastIndexOf('.')).toLowerCase())
        ? theirs.video : null;
      const mine = scanSong(theirs.id, names, txt, text);
      expect(mine, theirs.id).toMatchObject({ ...theirs, video, gap: expect.closeTo(theirs.gap, 6) });
    }
    expect(manifest.songs.length).toBeGreaterThan(0);
  });
});

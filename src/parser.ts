// UltraStar .txt chart parser.
// Timing follows UltraStar Deluxe: the file's #BPM is multiplied by 4 on load
// (USong.pas: MultBPM := 4), so one "beat" is 60 / (BPM * 4) seconds, and
// time(beat) = GAP/1000 + beat * beatDuration   (UNote.pas: GetTimeFromBeat).

import type { Chart, ChartLine, Note, NoteType } from './types';

const SCORE_FACTORS: Record<NoteType, number> = {
  ':': 1,  // normal
  '*': 2,  // golden
  'F': 0,  // freestyle, not scored
  'R': 1,  // rap
  'G': 2,  // golden rap
};

function isNoteType(value: string): value is NoteType {
  return value === ':' || value === '*' || value === 'F' || value === 'R' || value === 'G';
}

function headerNumber(headers: Record<string, string>, key: string, fallback = 0): number {
  const raw = headers[key];
  if (raw === undefined) return fallback;
  const value = Number.parseFloat(raw.replace(',', '.'));
  return Number.isFinite(value) ? value : fallback;
}

/**
 * @param gapOffsetMs Milliseconds to add to the chart's GAP header. Positive
 *   moves the words later against the audio. Everything downstream — note
 *   times, line times, the scoring clock — is derived from the one `gap`
 *   below, so the offset lands everywhere at once.
 */
export function parseChart(text: string, gapOffsetMs = 0): Chart {
  const headers: Record<string, string> = {};
  const lines: ChartLine[] = [];
  let current: ChartLine | null = null;
  let player = 1;
  let players = 1;

  for (const rawLine of text.replace(/^﻿/, '').split(/\r?\n/)) {
    // Note: never trim the end of a line. UltraStar marks word boundaries with
    // a trailing space on the syllable, so trimming runs the words together.
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim()) continue;

    const tag = line[0];
    if (tag === undefined) continue;

    if (tag === '#') {
      const index = line.indexOf(':');
      if (index > 0) headers[line.slice(1, index).trim().toUpperCase()] = line.slice(index + 1).trim();
      continue;
    }
    if (tag === 'E') break;
    if (tag === 'P') {
      players = Math.max(players, 2);
      player = Number.parseInt(line.slice(1).trim(), 10) || 1;
      current = null;
      continue;
    }
    if (player !== 1) continue; // v0 sings the P1 track only
    if (tag === '-') {
      current = null;
      continue;
    }
    if (!isNoteType(tag) || !/\s/.test(line[1] ?? '')) continue;

    const parts = line.slice(1).trim().split(/\s+/, 3);
    const beat = Number.parseInt(parts[0] ?? '', 10);
    const duration = Number.parseInt(parts[1] ?? '', 10);
    const tone = Number.parseInt(parts[2] ?? '', 10);
    if (!Number.isFinite(beat) || !Number.isFinite(duration) || !Number.isFinite(tone)) continue;

    // Drop the three numeric fields, keeping the syllable's own spacing.
    let syllable = line.slice(1).replace(/^\s+/, '');
    for (let i = 0; i < 3; i++) syllable = syllable.replace(/^\S+\s*/, '');

    const note: Note = { beat, duration, tone, text: syllable, type: tag, factor: SCORE_FACTORS[tag] };
    if (!current) {
      current = { notes: [], startBeat: beat, endBeat: beat + duration, start: 0, end: 0, scoreValue: 0 };
      lines.push(current);
    }
    current.notes.push(note);
    current.endBeat = Math.max(current.endBeat, beat + duration);
  }

  const bpm = headerNumber(headers, 'BPM');
  const beatDuration = bpm > 0 ? 60 / (bpm * 4) : 0;
  const gap = (headerNumber(headers, 'GAP') + gapOffsetMs) / 1000;
  const notes = lines.flatMap((line) => line.notes);
  const tones = notes.map((note) => note.tone);

  for (const line of lines) {
    line.start = gap + line.startBeat * beatDuration;
    line.end = gap + line.endBeat * beatDuration;
    line.scoreValue = line.notes.reduce((sum, n) => sum + n.duration * n.factor, 0);
  }

  const lastLine = lines.at(-1);
  return {
    headers,
    lines,
    bpm,
    beatDuration,
    gap,
    gapOffset: gapOffsetMs,
    scoreValue: notes.reduce((sum, note) => sum + note.duration * note.factor, 0),
    noteCount: notes.length,
    players,
    minTone: tones.length ? Math.min(...tones) : 0,
    maxTone: tones.length ? Math.max(...tones) : 12,
    start: headerNumber(headers, 'START', 0),
    end: headers.END === undefined ? null : headerNumber(headers, 'END') / 1000,
    videoGap: headerNumber(headers, 'VIDEOGAP', 0),
    duration: lastLine ? lastLine.end : 0,
    timeOf: (beat: number) => gap + beat * beatDuration,
    beatOf: (time: number) => (beatDuration > 0 ? (time - gap) / beatDuration : 0),
  };
}

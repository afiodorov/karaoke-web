import { describe, expect, it } from 'vitest';
import { parseChart } from '../src/parser';

const CHART = [
  '#TITLE:Test',
  '#ARTIST:Nobody',
  '#BPM:100',
  '#GAP:1000',
  ': 0 4 0 Hel',
  ': 4 4 2 lo ',
  '- 8',
  '* 10 4 5 gol',
  ': 14 2 7 ~den ',
  'F 16 4 9 free ',
  'E',
].join('\n');

describe('parseChart', () => {
  it('reads headers and applies UltraStar timing', () => {
    const chart = parseChart(CHART);
    expect(chart.headers.TITLE).toBe('Test');
    expect(chart.bpm).toBe(100);
    // one beat = 60 / (BPM * 4)
    expect(chart.beatDuration).toBeCloseTo(0.15, 10);
    expect(chart.gap).toBe(1);
    expect(chart.timeOf(0)).toBeCloseTo(1, 10);
    expect(chart.timeOf(4)).toBeCloseTo(1.6, 10);
    expect(chart.beatOf(1.6)).toBeCloseTo(4, 10);
  });

  it('splits lines on "-" and keeps note order', () => {
    const chart = parseChart(CHART);
    expect(chart.lines.length).toBe(2);
    expect(chart.lines[0]?.notes.length).toBe(2);
    expect(chart.lines[1]?.notes.length).toBe(3);
  });

  it('keeps trailing spaces, which separate words', () => {
    const chart = parseChart(CHART);
    expect(chart.lines[0]?.notes[1]?.text).toBe('lo ');
    expect(chart.lines[0]?.notes.map((note) => note.text).join('')).toBe('Hello ');
  });

  it('weights golden notes double and freestyle zero', () => {
    const chart = parseChart(CHART);
    const [golden, held, free] = chart.lines[1]?.notes ?? [];
    expect(golden?.type).toBe('*');
    expect(golden?.factor).toBe(2);
    expect(held?.factor).toBe(1);
    expect(free?.type).toBe('F');
    expect(free?.factor).toBe(0);
    // 4*1 + 4*1 + 4*2 + 2*1 + 4*0
    expect(chart.scoreValue).toBe(18);
  });

  it('stops at E and ignores anything after it', () => {
    const chart = parseChart(`${CHART}\n: 100 4 0 ignored`);
    expect(chart.noteCount).toBe(5);
  });

  it('strips a byte order mark', () => {
    expect(parseChart(`﻿${CHART}`).headers.TITLE).toBe('Test');
  });

  it('sings only the P1 track of a duet', () => {
    const duet = ['#BPM:100', '#GAP:0', 'P1', ': 0 4 0 mine ', 'P2', ': 0 4 0 theirs ', 'E'].join('\n');
    const chart = parseChart(duet);
    expect(chart.players).toBe(2);
    expect(chart.noteCount).toBe(1);
    expect(chart.lines[0]?.notes[0]?.text).toBe('mine ');
  });

  it('survives a chart with no notes', () => {
    const chart = parseChart('#TITLE:Empty\n#BPM:100\n#GAP:0\nE');
    expect(chart.lines).toEqual([]);
    expect(chart.scoreValue).toBe(0);
    expect(chart.duration).toBe(0);
  });

  it('treats a comma decimal BPM as a decimal point', () => {
    expect(parseChart('#BPM:339,3\n#GAP:0\n: 0 1 0 x\nE').bpm).toBeCloseTo(339.3, 10);
  });
});

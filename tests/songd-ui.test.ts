// What the Add songs dialog says about a job and its timing check.
import { describe, expect, it } from 'vitest';
import { baseLanguages, jobStatus, timingText } from '../src/library';
import type { Job, Timing } from '../src/library';

const job = (over: Partial<Job>): Job => ({
  id: 1, usdbId: 7, artist: 'A', title: 'T', state: 'queued', step: null,
  detail: null, error: null, folder: null, timing: null, ...over,
});

describe('jobStatus', () => {
  it('names the step a running job is on, with its detail', () => {
    expect(jobStatus(job({ state: 'running', step: 'separate' }))).toBe('Separating the vocals…');
    expect(jobStatus(job({ state: 'running', step: 'download', detail: 'audio' })))
      .toBe('Downloading — audio');
  });
  it('says why a job failed', () => {
    expect(jobStatus(job({ state: 'failed', error: 'no login' }))).toBe('Failed: no login');
  });
});

describe('timingText', () => {
  const t = (over: Partial<Timing>): Timing => ({ verdict: 'ok', shift: 0, applied: false, ...over });
  it('reports a fix it made, with the GAP before and after', () => {
    expect(timingText(t({ verdict: 'fix', shift: 0.5, applied: true, gapFrom: 66700, gapTo: 67200 })))
      .toBe('Timing: words moved +0.50 s (GAP 66700 → 67200)');
  });
  it('offers a suggestion without claiming it', () => {
    expect(timingText(t({ verdict: 'suggest', shift: -0.16 }))).toContain('maybe −0.16 s');
  });
  it('warns that a far suggestion may be a repeat', () => {
    expect(timingText(t({ verdict: 'suggest', shift: -3, far: -3 }))).toContain('repeat of the chorus');
  });
  it('says a drifting chart needs an ear', () => {
    expect(timingText(t({ verdict: 'drift', shift: 1.58 }))).toContain('needs an ear');
  });
  it('says nothing when there was no check', () => {
    expect(timingText(null)).toBe('');
  });
});

describe('baseLanguages', () => {
  it('reduces USDB variants to the language, most common first', () => {
    expect(baseLanguages(['English', 'Spanish', 'Russian (romanized)', 'English, Spanish',
      'Portuguese (Brazil)', 'Russian', 'English'])).toEqual(['English', 'Russian', 'Spanish', 'Portuguese']);
  });
});

// The mic delay, learned per output device.

import { describe, expect, it } from 'vitest';
import {
  MAX_DELAY, UNNAMED_OUTPUT, delayFor, outputName, parseDelays, recordDelay, setDelay,
} from '../src/calibration';

describe('the delay per device', () => {
  it('knows nothing of a device never measured', () => {
    expect(delayFor({}, 'AirPods Pro')).toBeNull();
  });

  it('takes the median of the last five, to the slider step', () => {
    let delays = {};
    for (const ms of [340, 352, 900, 361, 10, 348]) delays = recordDelay(delays, 'AirPods Pro', ms);
    // 340 has gone; 900 is clamped to the maximum and outvoted.
    expect(delays).toEqual({ 'AirPods Pro': { measured: [352, MAX_DELAY, 361, 10, 348] } });
    expect(delayFor(delays, 'AirPods Pro')).toBe(350);
  });

  it('keeps each device to itself', () => {
    const delays = recordDelay(recordDelay({}, 'AirPods Pro', 350), 'MacBook Pro Speakers', 75);
    expect(delayFor(delays, 'AirPods Pro')).toBe(350);
    expect(delayFor(delays, 'MacBook Pro Speakers')).toBe(75);
  });

  it('lets the slider replace what was measured', () => {
    const delays = setDelay(recordDelay(recordDelay({}, 'X', 300), 'X', 320), 'X', 120);
    expect(delays).toEqual({ X: { set: 120, measured: [] } });
    expect(delayFor(delays, 'X')).toBe(120);
  });

  it('drops a guess the moment something is measured, rather than averaging it in', () => {
    const delays = recordDelay(setDelay({}, 'AirPods Pro', 60), 'AirPods Pro', 410);
    expect(delayFor(delays, 'AirPods Pro')).toBe(410);
  });

  it('survives a store somebody broke', () => {
    expect(parseDelays('not json')).toEqual({});
    expect(parseDelays('[1,2]')).toEqual({});
    expect(parseDelays('{"A":{"measured":[1,"x",null,2]},"B":"no","C":{"measured":[]},"D":{"set":90}}'))
      .toEqual({ A: { measured: [1, 2] }, D: { set: 90, measured: [] } });
  });
});

describe('naming the output', () => {
  const device = (kind: MediaDeviceKind, deviceId: string, label: string) => ({ kind, deviceId, label });

  it("uses Chrome's default pseudo-device, without its prefix", () => {
    expect(outputName([
      device('audioinput', 'default', 'Default - Trust GXT234 (145f:0331)'),
      device('audiooutput', 'abc', 'MacBook Pro Speakers (Built-in)'),
      device('audiooutput', 'default', 'Default - AirPods Pro (Bluetooth)'),
    ])).toBe('AirPods Pro (Bluetooth)');
  });

  it('drops a USB id, so the name reads like the others', () => {
    expect(outputName([device('audiooutput', 'default', 'Default - Trust GXT234 (145f:0331)')]))
      .toBe('Trust GXT234');
  });

  it('falls back to the browser when nothing is named', () => {
    expect(outputName([])).toBe(UNNAMED_OUTPUT);
    expect(outputName([device('audiooutput', 'x', '')])).toBe(UNNAMED_OUTPUT);
    expect(outputName([device('audiooutput', 'default', 'Default')])).toBe(UNNAMED_OUTPUT);
  });
});

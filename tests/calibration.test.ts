// The mic delay, learned per output device.

import { describe, expect, it } from 'vitest';
import {
  UNNAMED_OUTPUT, delayFor, outputName, parseDelays, setDelay,
} from '../src/calibration';

describe('the delay per device', () => {
  it('knows nothing of a device never measured', () => {
    expect(delayFor({}, 'AirPods Pro')).toBeNull();
  });

  it('takes the median of what an older version measured, to the slider step', () => {
    const delays = parseDelays('{"AirPods Pro":{"measured":[352,800,361,10,348]}}');
    expect(delayFor(delays, 'AirPods Pro')).toBe(350);
  });

  it('keeps each device to itself', () => {
    const delays = setDelay(setDelay({}, 'AirPods Pro', 240), 'MacBook Pro Speakers', 60);
    expect(delayFor(delays, 'AirPods Pro')).toBe(240);
    expect(delayFor(delays, 'MacBook Pro Speakers')).toBe(60);
  });

  it('lets the slider replace what an older version measured', () => {
    const delays = setDelay(parseDelays('{"X":{"measured":[300,320]}}'), 'X', 240);
    expect(delays).toEqual({ X: { set: 240, measured: [] } });
    expect(delayFor(delays, 'X')).toBe(240);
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

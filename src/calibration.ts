/**
 * The microphone delay, learned per output device.
 *
 * A singer sings to what they hear, and what they hear depends on what is
 * playing it: laptop speakers are a few milliseconds behind the game, AirPods
 * about 0.3 s. One number in Settings cannot be right for both, and nobody
 * remembers to move it when they put their headphones in. So the delay is
 * kept per output device, by the name the browser gives it, and set from
 * measurement: after every song whose take could be lined up with the
 * original singer (see `measureLag`), the delay that would have put it in
 * time is recorded for the device the song played on, and the next song on
 * that device uses the median of the last few.
 *
 * A value nobody measured — what the slider was at before any of this, or
 * where somebody has just dragged it — is kept apart from the measurements:
 * it is used until the first song is measured, and never averaged in. A
 * guess of 60 ms beside one AirPods measurement of 410 is not a median of
 * 235; it is a guess that turned out wrong.
 */

export const DELAYS_KEY = 'sing.delays.v2';

/** Measurements kept per device: a median of five shrugs off one bad song. */
const KEEP = 5;

/** The slider's range, and the most a measurement may set. */
export const MAX_DELAY = 800;

/** Used for a device never measured, once any device has been. */
export const DEFAULT_DELAY = 60;

/** What to call the output when the browser will not name it (Safari,
 *  Firefox, phones): one delay for this browser, measured all the same. */
export const UNNAMED_OUTPUT = 'this browser';

/**
 * Samples between a note starting at the pitch worklet and the scorer seeing
 * its pitch. The volume gate looks at the oldest 1024 of the 4096 samples
 * analysed (`pitch-processor.ts`, as in USDX), so a note gets through once
 * it has filled three quarters of the window — 3072 samples — and analyses
 * come every 1024, half that on average. Measured by running the worklet on
 * a tone: seen 67–74 ms after it starts at 48 kHz; this says 75.
 *
 * The take places samples where they were heard and has no such lag, so it
 * is placed by the mic delay less this — which is what makes "mic delay +
 * measured lag" the delay the scorer wants.
 */
export const PITCH_LAG_SAMPLES = 3072 + 512;

export interface DeviceDelay {
  /** Set by hand (or inherited), used until something is measured. */
  set?: number;
  /** The last few measurements, oldest first. */
  measured: number[];
}

export type Delays = Record<string, DeviceDelay>;

/** The stored delays, or none: a half-written store must not take the app
 *  down, so anything that is not numbers where numbers belong is dropped. */
export function parseDelays(raw: string | null): Delays {
  const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: Delays = {};
    for (const [device, entry] of Object.entries(parsed)) {
      if (typeof entry !== 'object' || entry === null) continue;
      const { set, measured } = entry as { set?: unknown; measured?: unknown };
      const list = Array.isArray(measured) ? measured.filter(finite).slice(-KEEP) : [];
      if (!finite(set) && list.length === 0) continue;
      out[device] = finite(set) ? { set, measured: list } : { measured: list };
    }
    return out;
  } catch {
    return {};
  }
}

const clamp = (ms: number): number => Math.min(MAX_DELAY, Math.max(0, ms));

/** The delay for a device, to the slider's 5 ms: the median of what was
 *  measured, else what was set, else null for a device never seen. */
export function delayFor(delays: Delays, device: string): number | null {
  const entry = delays[device];
  if (!entry) return null;
  const sorted = [...entry.measured].sort((a, b) => a - b);
  if (sorted.length === 0) return entry.set === undefined ? null : Math.round(clamp(entry.set) / 5) * 5;
  const middle = sorted.length >> 1;
  const median = sorted.length % 2
    ? sorted[middle] as number
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
  return Math.round(clamp(median) / 5) * 5;
}

/** One more song's measurement for a device. */
export function recordDelay(delays: Delays, device: string, ms: number): Delays {
  const measured = [...(delays[device]?.measured ?? []), clamp(ms)].slice(-KEEP);
  return { ...delays, [device]: { measured } };
}

/** The slider: what the person set replaces what was measured, until the
 *  next song is measured from there. */
export function setDelay(delays: Delays, device: string, ms: number): Delays {
  return { ...delays, [device]: { set: clamp(ms), measured: [] } };
}

/**
 * The name of the device sound is playing on. Chrome lists a pseudo-device
 * with the id "default" labelled "Default - AirPods Pro"; that label, less
 * its prefix, is the key. Labels only arrive once the microphone has been
 * allowed, which it has by the time anyone sings.
 */
export function outputName(devices: Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>[]): string {
  const outputs = devices.filter((device) => device.kind === 'audiooutput');
  const current = outputs.find((device) => device.deviceId === 'default') ?? outputs[0];
  const label = current?.label.replace(/^Default - /, '')
    .replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '').trim();
  // Chrome on Linux calls it plain "Default", which names nothing.
  return label && label !== 'Default' ? label : UNNAMED_OUTPUT;
}

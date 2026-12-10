/**
 * HACK — iOS / iPadOS Safari audio workarounds. Meant to be removed.
 *
 * When a page opens the microphone, iOS moves the whole audio session into a
 * "voice call" mode: music is ducked to a separate, quieter volume, played
 * back in mono at a lower sample rate, and AirPods switch from their music
 * link to the phone-call one (their own microphone needs it). None of it can
 * be turned off from a web page. See WebKit bugs 311451, 236219, 271305,
 * 282939, 294623.
 *
 * What this file does to soften it:
 *   1. Use the device's built-in microphone rather than a Bluetooth headset's,
 *      when nobody has picked one in Settings, so AirPods can stay on their
 *      music link (`builtInMic`, used by openMic in main.ts).
 *   2. The audio-session dance from WebKit bug 282939: 'auto' before
 *      getUserMedia, 'play-and-record' after it, and back to 'playback' then
 *      'auto' once the last microphone closes, so the call mode does not
 *      outlive the song (`micOpening`, `micOpened`, `micClosed`, used by
 *      mic.ts).
 *   3. Echo cancellation off by default on an iPad, which stops the heaviest
 *      ducking (`IPAD_DEFAULTS`, applied once in main.ts).
 *   4. A readout of what is in force, after the microphone's name on the sing
 *      screen (`iosAudioNote`), so a test on the iPad can tell which of the
 *      above helped.
 *
 * To remove: delete this file and every line marked "ios-audio hack".
 */

/** iPhone, iPod or iPad — an iPad's Safari says it is a Mac, but a Mac has no
 *  touch screen. */
export const isAppleMobile: boolean = typeof navigator !== 'undefined'
  && (/iPhone|iPad|iPod/.test(navigator.userAgent)
    || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1));

/** The defaults an iPad starts from, once (see main.ts). */
export const IPAD_DEFAULTS = { echoCancellation: false };

interface AudioSession { type: string }

function session(): AudioSession | null {
  if (!isAppleMobile) return null;
  return (navigator as Navigator & { audioSession?: AudioSession }).audioSession ?? null;
}

/** How many microphones are open, so closing one of two singers' leaves the
 *  session alone. */
let open = 0;

function setType(type: string): void {
  const audio = session();
  if (!audio) return;
  try {
    audio.type = type;
  } catch { /* an older Safari that knows the object but not the type */ }
}

/** Just before getUserMedia. */
export function micOpening(): void {
  if (open === 0) setType('auto');
}

/** Once getUserMedia has handed over a stream. */
export function micOpened(): void {
  open += 1;
  setType('play-and-record');
}

/** After a microphone's tracks are stopped. */
export function micClosed(): void {
  open = Math.max(0, open - 1);
  if (open > 0) return;
  setType('playback');
  setType('auto');
}

/** What iOS calls its own microphone, as opposed to a headset's. */
const BUILT_IN = /\b(iPhone|iPad|iPod)\b|built-in/i;

/**
 * The device id of the built-in microphone, when the one in use is a headset's
 * and there is a built-in one to switch to; otherwise null. Labels are only
 * there once the microphone has been allowed, which by now it has.
 */
export async function builtInMic(inUse: string): Promise<string | null> {
  if (!isAppleMobile || BUILT_IN.test(inUse)) return null;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const own = devices.find((device) => device.kind === 'audioinput' && BUILT_IN.test(device.label));
    return own?.deviceId || null;
  } catch {
    return null;
  }
}

/** For the sing screen: echo cancellation and the session type, after the mic. */
export function iosAudioNote(cancellingEcho: boolean | null): string {
  if (!isAppleMobile) return '';
  const echo = cancellingEcho === null ? '?' : cancellingEcho ? 'on' : 'off';
  return ` · echo cancel ${echo} · session ${session()?.type ?? 'n/a'}`;
}

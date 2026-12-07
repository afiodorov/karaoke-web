import './style.css';
import { parseChart } from './parser';
import { Mic } from './mic';
import { Game, playerColour } from './game';
import { MANIFEST_VERSION } from './types';
import type { Difficulty, Manifest, Settings, SongEntry, SongResult } from './types';

const SETTINGS_KEY = 'sing.settings.v1';
const GAPS_KEY = 'sing.gaps.v1';

const DEFAULTS: Settings = {
  deviceId: '', singerName: '', secondSinger: false, secondDeviceId: '',
  secondSingerName: '',
  difficulty: 1, micDelay: 60, threshold: 0.05,
  echoCancellation: true, showVideo: true, practice: false, tuning: false,
};

function loadSettings(): Settings {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}');
    if (typeof stored !== 'object' || stored === null) return { ...DEFAULTS };
    return { ...DEFAULTS, ...(stored as Partial<Settings>) };
  } catch {
    return { ...DEFAULTS };
  }
}

const settings = loadSettings();
const saveSettings = (): void => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`missing element #${id}`);
  return found as T;
}

/**
 * Where the song library is served from. Relative by default, so the app and
 * the library share an origin and the session cookie covers both. Point
 * VITE_SONGS_BASE at an absolute URL to move the library elsewhere — a bucket,
 * another host — without touching anything else. A trailing slash is added if
 * it is missing, because every caller concatenates straight onto it.
 *
 * Cross-origin, `<audio>`, `<video>` and `<img>` still load without CORS
 * headers, but the chart is read with fetch() and so needs
 * Access-Control-Allow-Origin on whatever serves it.
 */
const SONGS_BASE = (import.meta.env.VITE_SONGS_BASE ?? 'songs/').replace(/\/?$/, '/');

const songUrl = (song: SongEntry, file: string): string =>
  `${SONGS_BASE}${encodeURIComponent(song.id)}/${encodeURIComponent(file)}`;

let songs: SongEntry[] = [];
/**
 * One entry per singer, in player order: the microphone they are being heard
 * on, or the reason they have none. A singer with no microphone still gets a
 * scorer — they simply score nothing — so one broken microphone does not stop
 * the other person singing.
 */
interface MicAttempt {
  mic: Mic | null;
  /** The error name, when there is no microphone. */
  problem: string | null;
}
let micAttempts: MicAttempt[] = [];
let game: Game | null = null;
let currentSong: SongEntry | null = null;
/** The current song's raw chart, kept so it can be re-cut at a new gap. */
let chartText: string | null = null;
let gapOffset = 0;

function showNotice(message: string): void {
  const notice = element('notice');
  notice.textContent = message;
  notice.hidden = false;
}

function hideNotice(): void {
  element('notice').hidden = true;
}

function showScreen(name: string): void {
  for (const section of document.querySelectorAll<HTMLElement>('.screen')) {
    section.classList.toggle('active', section.id === name);
  }
}

const PRACTICE_NOTICE = 'Practice mode — not scoring';

/** How many people this browser is set up to score. */
function singerCount(): number {
  return settings.secondSinger ? 2 : 1;
}

function deviceIdFor(player: number): string {
  return player === 0 ? settings.deviceId : settings.secondDeviceId;
}

/** The name this singer has been given, if any. */
function chosenName(player: number): string {
  return (player === 0 ? settings.singerName : settings.secondSingerName).trim();
}

/** What to call a singer on screen: their name, or which singer they are. */
function singerName(player: number): string {
  return chosenName(player) || `Singer ${player + 1}`;
}

/** Open one singer's microphone, or come back with why not. */
async function openMic(player: number): Promise<MicAttempt> {
  try {
    const mic = await new Mic().start({
      deviceId: deviceIdFor(player),
      echoCancellation: settings.echoCancellation,
      threshold: settings.threshold,
    });
    return { mic, problem: null };
  } catch (error) {
    return { mic: null, problem: error instanceof Error ? error.name : 'unknown error' };
  }
}

function stopMics(): void {
  for (const attempt of micAttempts) attempt.mic?.stop();
  micAttempts = [];
}

/* ------------------------------- browser ------------------------------- */

function renderGrid(filter = ''): void {
  const needle = filter.trim().toLowerCase();
  const visible = songs.filter((song) => !needle
    || `${song.artist} ${song.title} ${song.language}`.toLowerCase().includes(needle));

  const grid = element('grid');
  grid.textContent = '';

  for (const song of visible) {
    const card = document.createElement('button');
    card.className = 'card';

    const art = song.cover ?? song.background;
    const image = document.createElement('img');
    image.loading = 'lazy';
    image.alt = '';
    if (art) image.src = songUrl(song, art);

    const meta = document.createElement('div');
    meta.className = 'meta';
    const minutes = Math.floor(song.duration / 60);
    const seconds = String(Math.round(song.duration % 60)).padStart(2, '0');
    meta.innerHTML = '<div class="title"></div><div class="artist"></div><div class="tags"></div>';
    (meta.querySelector('.title') as HTMLElement).textContent = song.title;
    (meta.querySelector('.artist') as HTMLElement).textContent = song.artist;
    const tags = meta.querySelector('.tags') as HTMLElement;
    const length = document.createElement('span');
    length.textContent = `${minutes}:${seconds}`;
    tags.append(length);
    if (song.video) {
      const badge = document.createElement('span');
      badge.textContent = 'video';
      tags.append(badge);
    }

    card.append(image, meta);
    card.addEventListener('click', () => void startSong(song));
    grid.append(card);
  }

  element('count').textContent = `${visible.length} of ${songs.length} songs`;
}

/* -------------------------------- singing ------------------------------- */

let startToken = 0;

/**
 * Resolves when the element has enough data to play, rejects if it fails or
 * stalls. Without the error and timeout paths a missing file leaves the caller
 * awaiting forever, on a black screen with the microphone live.
 */
function mediaReady(media: HTMLMediaElement, timeoutMs = 20_000): Promise<void> {
  if (media.readyState >= 2) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error('it took too long to load'));
    }, timeoutMs);
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      controller.abort();
      if (error) reject(error);
      else resolve();
    };
    const options = { signal: controller.signal };
    media.addEventListener('loadeddata', () => finish(), options);
    media.addEventListener('error', () => {
      finish(new Error(media.error?.message || 'the file could not be loaded'));
    }, options);
  });
}

/**
 * Loads and starts a song. Safe to call while another start is still in
 * flight: each call takes a token, tears down whatever was playing, and
 * abandons itself at the next await once a newer call has begun. Without this
 * a double-tapped song card leaves an unreachable Game whose animation loop
 * keeps drawing over the new one for the rest of the session.
 */
/** Gap corrections made on this machine, keyed by song id, in milliseconds.
 *  They take precedence over the ones shipped in the manifest. */
function loadGaps(): Record<string, number> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(GAPS_KEY) ?? '{}');
    if (typeof stored !== 'object' || stored === null) return {};
    const out: Record<string, number> = {};
    for (const [id, value] of Object.entries(stored as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) out[id] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function gapOffsetFor(song: SongEntry): number {
  return loadGaps()[song.id] ?? song.gapOffset ?? 0;
}

function storeGaps(gaps: Record<string, number>): void {
  try {
    localStorage.setItem(GAPS_KEY, JSON.stringify(gaps));
  } catch { /* a full or disabled store must not stop the tuning */ }
}

/**
 * Remember a correction locally, and — when something is listening on `/__gap`
 * — write it through so it outlives this browser.
 *
 * Two different things listen. In dev it is Vite's middleware, which records
 * the correction in `song-overrides.json` and answers 204; the chart is
 * untouched, so the local copy stays. In production it is `gapd` on the box,
 * which edits the chart's `#GAP` line itself and answers 200 — and then the
 * local copy has to go, which `absorbWriteThrough` does.
 */
async function saveGapOffset(song: SongEntry, offset: number): Promise<void> {
  const gaps = loadGaps();
  if (offset === 0) delete gaps[song.id];
  else gaps[song.id] = offset;
  storeGaps(gaps);
  try {
    const response = await fetch('/__gap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: song.id, offset }),
    });
    // 204 is the dev middleware, which has no body and changed no chart.
    if (response.ok && response.status !== 204) await absorbWriteThrough(song, response);
  } catch { /* nothing listening: the local copy is all we get */ }
}

/**
 * Forget a correction that is now baked into the chart file.
 *
 * `gapOffsetFor` is `localStorage ?? song.gapOffset ?? 0`, so a correction
 * living in the chart *and* still remembered here would be applied twice the
 * next time the song is played — the words would end up twice as far out as
 * they started. The server clears the override in the served `songs.json` for
 * everyone else; this clears the two copies this browser holds.
 *
 * `chartText` and `gapOffset` are deliberately left alone. The game is already
 * tuned correctly against the chart as it was loaded, and re-cutting it now
 * would only reproduce the same result; the next play fetches the fixed chart
 * and needs no offset at all.
 */
async function absorbWriteThrough(song: SongEntry, response: Response): Promise<void> {
  let written = false;
  try {
    const body = await response.json() as { written?: unknown };
    written = body.written === true;
  } catch { return; }          // not gapd, or not JSON: leave the local copy
  if (!written) return;
  const gaps = loadGaps();
  delete gaps[song.id];
  storeGaps(gaps);
  song.gapOffset = 0;
  showTuning(gapOffset, 'saved to the chart');
}

function showTuning(offset: number, note = ''): void {
  const badge = element('tuning');
  badge.hidden = !settings.tuning;
  const sign = offset > 0 ? '+' : '';
  badge.textContent = `Gap ${sign}${Math.round(offset)} ms${note ? ` · ${note}` : ''}`;
}

/** Re-cut the chart at a new gap and hand it to the game mid-song. */
function retune(offset: number, note: string): void {
  if (!game || !currentSong || chartText === null) return;
  game.retune(parseChart(chartText, offset));
  gapOffset = offset;
  void saveGapOffset(currentSong, offset);
  showTuning(offset, note);
}

/** The biggest correction a single tap is allowed to make. Past this the tap
 *  was almost certainly meant for a different line. */
const MAX_TAP_MS = 3000;

/** Align the chart to a tap on the first word of the line showing on screen. */
function tapToSet(): void {
  if (!game) return;
  const at = element<HTMLAudioElement>('audio').currentTime;
  const target = game.displayedLineStart(at);
  if (target === null) {
    showTuning(gapOffset, 'no line to tap against');
    return;
  }
  const delta = (at - target) * 1000;
  if (Math.abs(delta) > MAX_TAP_MS) {
    showTuning(gapOffset, `that tap is ${(delta / 1000).toFixed(1)} s out — ignored`);
    return;
  }
  retune(gapOffset + delta, 'tapped');
}

async function startSong(song: SongEntry): Promise<void> {
  const token = ++startToken;
  const superseded = (): boolean => token !== startToken;

  stopSong();
  hideNotice();
  currentSong = song;

  let chart;
  try {
    const response = await fetch(songUrl(song, song.txt));
    if (!response.ok) throw new Error(`the chart returned ${response.status}`);
    chartText = await response.text();
    gapOffset = gapOffsetFor(song);
    chart = parseChart(chartText, gapOffset);
  } catch (error) {
    if (superseded()) return;
    abandonSong(song, error);
    return;
  }
  if (superseded()) return;

  const audio = element<HTMLAudioElement>('audio');
  audio.src = songUrl(song, song.audio);

  const video = element<HTMLVideoElement>('video');
  const image = element<HTMLImageElement>('backdrop-image');
  const useVideo = settings.showVideo && song.video !== null;
  video.classList.toggle('on', useVideo);
  image.classList.toggle('on', !useVideo);
  if (useVideo && song.video) {
    video.src = songUrl(song, song.video);
  } else {
    const art = song.background ?? song.cover;
    if (art) image.src = songUrl(song, art);
    else image.removeAttribute('src');
  }

  element('now-playing').textContent = `${song.artist} — ${song.title}`;
  showTuning(gapOffset);

  if (settings.practice) {
    // Still one scorer per singer, so the staff and the lyrics behave the same
    // as they will when the microphones are back.
    micAttempts = Array.from({ length: singerCount() }, () => ({ mic: null, problem: null }));
    showMicState(PRACTICE_NOTICE);
  } else {
    // One at a time: two getUserMedia calls in flight at once makes Chrome's
    // permission prompts race, and a failure has to be attributed to the
    // singer it belongs to.
    const opened: MicAttempt[] = [];
    for (let player = 0; player < singerCount(); player += 1) {
      opened.push(await openMic(player));
      if (superseded()) {
        for (const attempt of opened) attempt.mic?.stop();
        return;
      }
    }
    micAttempts = opened;
    showMicState();
  }

  showScreen('sing');

  try {
    await mediaReady(audio);
  } catch (error) {
    if (superseded()) return;
    abandonSong(song, error);
    return;
  }
  if (superseded()) return;

  game = new Game({
    canvas: element<HTMLCanvasElement>('stage'),
    chart,
    audio,
    video: useVideo ? video : null,
    mics: micAttempts.map((attempt) => attempt.mic),
    names: micAttempts.map((_, player) => singerName(player)),
    settings,
    onFinish: showResult,
  });
  game.start();
}

/**
 * Stop singing and show the score so far. The line in progress is left
 * unsettled, so its bonus is not awarded for a line that was not finished.
 */
function endSongEarly(): void {
  if (!game) return;
  const results = game.results();
  game.stop();
  showResult(results, true);
}

/** Give up on a song that cannot be played, and say why. */
function abandonSong(song: SongEntry, error: unknown): void {
  stopSong();
  showScreen('browse');
  const reason = error instanceof Error ? error.message : String(error);
  showNotice(`Could not play "${song.artist} — ${song.title}": ${reason}.`);
}

function stopSong(): void {
  game?.stop();
  game = null;
  stopMics();

  // Clearing src does not abort the resource already selected: load() does.
  // Otherwise the previous video keeps downloading in the background.
  const audio = element<HTMLAudioElement>('audio');
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  const video = element<HTMLVideoElement>('video');
  video.pause();
  video.removeAttribute('src');
  video.load();
}

const number = (value: number): string => value.toLocaleString('en-US');

function showResult(results: SongResult[], stoppedEarly = false): void {
  game = null;
  stopMics();
  const first = results[0];
  if (!first) return;

  if (currentSong) {
    const name = `${currentSong.artist} — ${currentSong.title}`;
    element('result-song').textContent = stoppedEarly ? `${name} · stopped early` : name;
  }

  const second = results[1];
  // With one singer and no name chosen, the card is exactly what it always
  // was: nothing above the rating, no second column, no winner. A singer who
  // has given a name still gets to see it.
  element('result-who').hidden = second === undefined && chosenName(0) === '';
  element('result-player-2').hidden = second === undefined;
  fillResultColumn(0, first);
  if (second) fillResultColumn(1, second);
  showWinner(results);
  showScreen('result');
}

function fillResultColumn(player: number, result: SongResult): void {
  const suffix = player === 0 ? '' : '-2';
  const who = element(`result-who${suffix}`);
  who.textContent = singerName(player);
  // The same colour the canvas drew them in, so the columns and the staff
  // agree about who is who.
  who.style.color = playerColour(player);
  element(`result-rating${suffix}`).textContent = result.rating;
  element(`result-total${suffix}`).textContent = number(result.total);
  element(`result-notes${suffix}`).textContent = number(result.notes);
  element(`result-golden${suffix}`).textContent = number(result.golden);
  element(`result-line${suffix}`).textContent = number(result.lineBonus);
}

function showWinner(results: SongResult[]): void {
  const banner = element('result-winner');
  banner.hidden = results.length < 2;
  if (results.length < 2) return;

  const ranked = results
    .map((result, player) => ({ player, total: result.total }))
    .sort((a, b) => b.total - a.total);
  const best = ranked[0] as { player: number; total: number };
  const next = ranked[1] as { player: number; total: number };

  if (best.total === next.total) {
    banner.textContent = `A tie, at ${number(best.total)}`;
    banner.style.color = 'var(--text)';
  } else {
    banner.textContent = `${singerName(best.player)} wins by ${number(best.total - next.total)}`;
    banner.style.color = playerColour(best.player);
  }
}

/* ------------------------------- settings ------------------------------- */

/** Tidy a browser device label: "Default - Trust GXT234 (145f:0331)" -> "Trust GXT234". */
function deviceName(label: string): string {
  return label.replace(/^Default - /, '').replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '').trim();
}

/**
 * Which microphone is in use is worth knowing but not worth watching: it is
 * shown while the song is paused, and whenever something is wrong, and stays
 * out of the way the rest of the time.
 */
function updateMicVisibility(): void {
  const micState = element('mic-state');
  const audio = element<HTMLAudioElement>('audio');
  const working = micState.classList.contains('live');
  micState.hidden = working && !audio.paused;
}

/**
 * Name the microphone each singer is on. "Live" alone hid a Chrome quirk where
 * it kept using the built-in one however the system default was set — and with
 * two singers it also hid which of them was not being heard.
 */
function micDescription(attempt: MicAttempt): string {
  if (attempt.problem !== null) return `none (${attempt.problem})`;
  return (attempt.mic ? deviceName(attempt.mic.label) : '') || 'live';
}

/** One singer: "Mic: Trust GXT234", the wording this has always used. */
function showOneMicState(micState: HTMLElement): boolean {
  const only = micAttempts[0];
  if (!only || only.problem !== null) {
    micState.textContent = `No microphone (${only?.problem ?? 'unknown error'}) — not scoring`;
    return false;
  }
  const name = only.mic ? deviceName(only.mic.label) : '';
  micState.textContent = name ? `Mic: ${name}` : 'Microphone live';
  return true;
}

/**
 * Two singers: say whose microphone is whose, in their own colours. "1:" and
 * "2:" meant nothing to anyone holding one of them — the question being asked
 * while the song is paused is "which of these is mine?".
 */
function showManyMicStates(micState: HTMLElement): boolean {
  micState.textContent = '';
  micAttempts.forEach((attempt, player) => {
    if (player > 0) micState.append(document.createTextNode(' · '));
    const who = document.createElement('b');
    who.textContent = singerName(player);
    who.style.color = playerColour(player);
    micState.append(who, document.createTextNode(` ${micDescription(attempt)}`));
  });
  return micAttempts.every((attempt) => attempt.problem === null);
}

function showMicState(problem?: string): void {
  const micState = element('mic-state');
  if (problem !== undefined) {
    micState.textContent = problem;
    micState.className = 'mic-state off';
  } else {
    const ok = micAttempts.length <= 1
      ? showOneMicState(micState)
      : showManyMicStates(micState);
    micState.className = ok ? 'mic-state live' : 'mic-state off';
  }
  updateMicVisibility();
}

/**
 * Bring a song that is already playing in line with the number of singers in
 * Settings: somebody joining is scored from where they joined, and somebody
 * leaving takes their score with them — they are not on the result screen.
 *
 * Does nothing between songs; the next song starts from Settings anyway.
 */
async function applySingerCount(): Promise<void> {
  if (!game) return;
  const wanted = singerCount();

  while (micAttempts.length > wanted && micAttempts.length > 1) {
    const leaving = micAttempts.pop();
    leaving?.mic?.stop();
    game.removeSinger(micAttempts.length);
  }

  while (micAttempts.length < wanted) {
    const player = micAttempts.length;
    // Practice mode scores nobody, but a joiner still gets a scorer so the
    // staff and the result screen look the way they will with a microphone.
    const attempt = settings.practice ? { mic: null, problem: null } : await openMic(player);
    if (!game) {                       // the song ended while we were asking
      attempt.mic?.stop();
      return;
    }
    micAttempts.push(attempt);
    game.addSinger(attempt.mic, singerName(player));
  }
  // Practice mode has its own message, and losing it to a list of microphones
  // that are not listening would be a lie.
  if (settings.practice) showMicState(PRACTICE_NOTICE);
  else showMicState();
}

/**
 * Switch one singer's microphone while a song is playing, so the pickers in
 * Settings are usable in the moment rather than only before the next song.
 */
async function applyMicDevice(player: number): Promise<void> {
  if (!game || settings.practice) return;
  const current = micAttempts[player];
  if (!current) return;                   // not a singer in this song
  current.mic?.stop();
  micAttempts[player] = { mic: null, problem: null };
  game.setMic(null, player);
  const opened = await openMic(player);
  micAttempts[player] = opened;
  game.setMic(opened.mic, player);
  showMicState();
}

/** True when Settings paused the song, so closing it can start things again. */
let resumeAfterSettings = false;

/** Open Settings, pausing the song first — nobody wants the chorus running
 *  while they hunt for the right microphone. */
function openSettings(): void {
  if (game && !game.paused && element('sing').classList.contains('active')) {
    game.pause();
    resumeAfterSettings = true;
  }
  void fillDevices().then(() => element<HTMLDialogElement>('settings').showModal());
}

/** The audio inputs as last enumerated, kept so the two pickers can be
 *  checked against each other without asking the browser again. */
let knownDevices: MediaDeviceInfo[] = [];

function setDeviceId(player: number, id: string): void {
  if (player === 0) settings.deviceId = id;
  else settings.secondDeviceId = id;
}

function fillPicker(select: HTMLSelectElement, player: number): void {
  select.textContent = '';
  const system = document.createElement('option');
  system.value = '';
  system.textContent = 'System default';
  select.append(system);
  for (const device of knownDevices) {
    // Chrome also lists "default" and "communications" pseudo-devices, which
    // are aliases for whatever the system is set to. The entry above already
    // means that, and showing both puts the same microphone in the list
    // twice under the same name.
    if (device.deviceId === 'default' || device.deviceId === 'communications') continue;
    const option = document.createElement('option');
    option.value = device.deviceId;
    option.textContent = deviceName(device.label) || `Microphone ${select.length}`;
    select.append(option);
  }

  // Chrome rotates device ids, and USB microphones get unplugged. A saved id
  // that is no longer offered would make getUserMedia reject with
  // OverconstrainedError on every song, so fall back to the system default.
  if (![...select.options].some((option) => option.value === deviceIdFor(player))) {
    setDeviceId(player, '');
    saveSettings();
  }
  select.value = deviceIdFor(player);
}

/**
 * Two singers on one microphone cannot be told apart: both scores would follow
 * whichever voice is louder. The pickers still allow it — the browser's device
 * list is not always trustworthy, and a shared microphone is a reasonable way
 * to see the second staff — but it is worth saying out loud.
 */
function showMicClash(): void {
  const warning = element('mic-clash');
  warning.hidden = true;
  if (!settings.secondSinger) return;

  if (settings.deviceId === settings.secondDeviceId) {
    warning.textContent = settings.deviceId === ''
      ? 'Both singers are on the system default, which is one microphone.'
      : 'Both singers are on the same microphone.';
    warning.hidden = false;
    return;
  }
  // '' means the system default, which Chrome also exposes as the pseudo-device
  // "default" — and that shares its groupId with the real device behind it, so
  // picking that device explicitly for the other singer is the same clash.
  const groupOf = (id: string): string | undefined =>
    knownDevices.find((device) => device.deviceId === (id || 'default'))?.groupId;
  const first = groupOf(settings.deviceId);
  if (first !== undefined && first === groupOf(settings.secondDeviceId)) {
    warning.textContent = 'Those two entries are the same physical microphone.';
    warning.hidden = false;
  }
}

async function fillDevices(): Promise<void> {
  try {
    let devices = await Mic.devices();
    // Before permission is granted the browser hides the labels, which leaves
    // the picker a list of "Microphone 2", "Microphone 3". One short request
    // unlocks the real names.
    if (devices.length && devices.every((device) => !device.label)) {
      try {
        const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
        probe.getTracks().forEach((track) => track.stop());
        devices = await Mic.devices();
      } catch { /* refused: fall back to the numbered list */ }
    }
    knownDevices = devices;
  } catch { /* labels need permission; the default entry still works */ }

  fillPicker(element<HTMLSelectElement>('mic-device'), 0);
  fillPicker(element<HTMLSelectElement>('mic-device-2'), 1);
  element('second-mic-row').hidden = !settings.secondSinger;
  showMicClash();
}

function bindSettings(): void {
  const secondSinger = element<HTMLInputElement>('second-singer');
  const singerNameInput = element<HTMLInputElement>('singer-name');
  const secondNameInput = element<HTMLInputElement>('singer-name-2');
  const difficulty = element<HTMLSelectElement>('difficulty');
  const delay = element<HTMLInputElement>('delay');
  const threshold = element<HTMLInputElement>('threshold');
  const aec = element<HTMLInputElement>('aec');
  const showVideo = element<HTMLInputElement>('show-video');
  const practice = element<HTMLInputElement>('practice');
  const tuning = element<HTMLInputElement>('tuning-on');

  secondSinger.checked = settings.secondSinger;
  singerNameInput.value = settings.singerName;
  secondNameInput.value = settings.secondSingerName;
  difficulty.value = String(settings.difficulty);
  delay.value = String(settings.micDelay);
  element('delay-out').textContent = `${settings.micDelay} ms`;
  threshold.value = String(settings.threshold);
  element('threshold-out').textContent = settings.threshold.toFixed(2);
  aec.checked = settings.echoCancellation;
  showVideo.checked = settings.showVideo;
  practice.checked = settings.practice;
  tuning.checked = settings.tuning;

  const audioEl = element<HTMLAudioElement>('audio');
  audioEl.addEventListener('play', updateMicVisibility);
  audioEl.addEventListener('pause', updateMicVisibility);

  element('open-settings').addEventListener('click', openSettings);
  element<HTMLDialogElement>('settings').addEventListener('close', () => {
    if (!resumeAfterSettings) return;
    resumeAfterSettings = false;
    game?.resume();
  });
  element<HTMLSelectElement>('mic-device').addEventListener('change', (event) => {
    settings.deviceId = (event.target as HTMLSelectElement).value;
    saveSettings();
    showMicClash();
    void applyMicDevice(0);           // take effect now, not next song
  });
  element<HTMLSelectElement>('mic-device-2').addEventListener('change', (event) => {
    settings.secondDeviceId = (event.target as HTMLSelectElement).value;
    saveSettings();
    showMicClash();
    void applyMicDevice(1);
  });
  const bindName = (input: HTMLInputElement, player: number): void => {
    input.addEventListener('input', () => {
      if (player === 0) settings.singerName = input.value;
      else settings.secondSingerName = input.value;
      saveSettings();
      // Mid-song, so a name typed during a pause shows on the staff at once.
      game?.setName(player, singerName(player));
    });
  };
  bindName(singerNameInput, 0);
  bindName(secondNameInput, 1);
  secondSinger.addEventListener('change', () => {
    settings.secondSinger = secondSinger.checked;
    saveSettings();
    element('second-mic-row').hidden = !settings.secondSinger;
    showMicClash();
    void applySingerCount();          // join or leave the song in progress
  });
  // Plugging a microphone in or pulling it out changes the list.
  navigator.mediaDevices?.addEventListener?.('devicechange', () => {
    if (element<HTMLDialogElement>('settings').open) void fillDevices();
  });
  difficulty.addEventListener('change', () => {
    settings.difficulty = Number(difficulty.value) as Difficulty;
    saveSettings();
  });
  delay.addEventListener('input', () => {
    settings.micDelay = Number(delay.value);
    element('delay-out').textContent = `${settings.micDelay} ms`;
    saveSettings();
  });
  threshold.addEventListener('input', () => {
    settings.threshold = Number(threshold.value);
    element('threshold-out').textContent = settings.threshold.toFixed(2);
    for (const attempt of micAttempts) attempt.mic?.setThreshold(settings.threshold);
    saveSettings();
  });
  aec.addEventListener('change', () => { settings.echoCancellation = aec.checked; saveSettings(); });
  showVideo.addEventListener('change', () => { settings.showVideo = showVideo.checked; saveSettings(); });
  practice.addEventListener('change', () => { settings.practice = practice.checked; saveSettings(); });
  tuning.addEventListener('change', () => {
    settings.tuning = tuning.checked;
    saveSettings();
    showTuning(gapOffset);
  });
}

/* --------------------------------- boot --------------------------------- */

/**
 * Whether this keystroke belongs to something the user is typing into.
 *
 * The single-letter shortcuts are what make the sing screen usable without a
 * keyboard map, but they are bound on the document, so they also fired while
 * someone was searching the song list: typing "Juanes" opened Settings on the
 * S and swallowed the letter, and "Fallin'" went full screen on the F.
 */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.tagName === 'INPUT'
    || target.tagName === 'TEXTAREA'
    || target.tagName === 'SELECT';
}

async function main(): Promise<void> {
  bindSettings();
  element<HTMLInputElement>('search').addEventListener('input', (event) => {
    renderGrid((event.target as HTMLInputElement).value);
  });
  element('quit').addEventListener('click', () => { stopSong(); showScreen('browse'); });
  element('again').addEventListener('click', () => { if (currentSong) void startSong(currentSong); });
  element('to-list').addEventListener('click', () => { stopSong(); showScreen('browse'); });

  document.addEventListener('keydown', (event) => {
    // While Settings is open its own controls own the keyboard: arrows move
    // sliders, Esc closes the dialog. Acting on those here too would nudge the
    // song about behind the dialog.
    if (element<HTMLDialogElement>('settings').open) return;
    // The search box owns every letter it is given.
    if (isTyping(event.target)) return;

    const singing = element('sing').classList.contains('active');
    const onResult = element('result').classList.contains('active');
    if (event.key === 'Escape') {
      if (singing && game) endSongEarly();   // show what was scored first
      else if (singing || onResult) {
        stopSong();
        showScreen('browse');
      }
      return;
    }
    // Settings mid-song, so the microphone can be changed without stopping.
    if (event.key === 's' || event.key === 'S') {
      event.preventDefault();
      openSettings();
      return;
    }

    // Fullscreen works from the song list too, not just mid-song.
    if (event.key === 'f' || event.key === 'F') {
      event.preventDefault();
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
      else void document.documentElement.requestFullscreen().catch(() => {});
      return;
    }

    if (!singing || !game) return;

    // Only swallow these while singing: on the result screen Space has to keep
    // activating the focused button, and the arrows have to scroll.
    if (event.key === ' ') {
      event.preventDefault();
      game.togglePause();
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      game.skipGap();
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      game.rewind();
    }
    // Coarse navigation: a minute at a time, for finding a spot in a long song.
    if (event.key === '<' || event.key === ',') {
      event.preventDefault();
      game.jump(-60);
    }
    if (event.key === '>' || event.key === '.') {
      event.preventDefault();
      game.jump(60);
    }

    // Chart tuning, off unless asked for: a stray keypress must not silently
    // detune a song for everyone who plays it afterwards.
    if (!settings.tuning) return;
    const step = event.shiftKey ? 100 : 10;
    if (event.key === 't' || event.key === 'T') {
      event.preventDefault();
      tapToSet();
    }
    if (event.key === '[') {
      event.preventDefault();
      retune(gapOffset - step, 'words earlier');
    }
    if (event.key === ']') {
      event.preventDefault();
      retune(gapOffset + step, 'words later');
    }
    if (event.key === '\\') {
      event.preventDefault();
      retune(0, 'back to the chart');
    }
  });

  const manifest = await (await fetch('songs.json')).json() as Manifest;
  if (manifest.version !== MANIFEST_VERSION) {
    throw new Error(
      `songs.json is version ${manifest.version}, this build expects ${MANIFEST_VERSION}. Re-run: npm run songs`,
    );
  }
  songs = manifest.songs;
  renderGrid();
}

void main().catch((error: unknown) => {
  const reason = error instanceof Error ? error.message : String(error);
  showNotice(`The song list could not be loaded: ${reason}`);
});

import './style.css';
import { parseChart } from './parser';
import { Mic } from './mic';
import { Game } from './game';
import { MANIFEST_VERSION } from './types';
import type { Difficulty, Manifest, Settings, SongEntry, SongResult } from './types';

const SETTINGS_KEY = 'sing.settings.v1';
const GAPS_KEY = 'sing.gaps.v1';

const DEFAULTS: Settings = {
  deviceId: '', difficulty: 1, micDelay: 60, threshold: 0.05,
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

const songUrl = (song: SongEntry, file: string): string =>
  `songs/${encodeURIComponent(song.id)}/${encodeURIComponent(file)}`;

let songs: SongEntry[] = [];
let mic: Mic | null = null;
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

/** Remember a correction locally, and — when a dev server is listening —
 *  write it through to song-overrides.json so it ships to everyone else. */
async function saveGapOffset(song: SongEntry, offset: number): Promise<void> {
  const gaps = loadGaps();
  if (offset === 0) delete gaps[song.id];
  else gaps[song.id] = offset;
  try {
    localStorage.setItem(GAPS_KEY, JSON.stringify(gaps));
  } catch { /* a full or disabled store must not stop the tuning */ }
  try {
    await fetch('/__gap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: song.id, offset }),
    });
  } catch { /* no dev server: the local copy is all we get */ }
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
  const micState = element('mic-state');

  if (settings.practice) {
    showMicState(null, 'Practice mode — not scoring');
  } else {
    try {
      const started = await new Mic().start({
        deviceId: settings.deviceId,
        echoCancellation: settings.echoCancellation,
        threshold: settings.threshold,
      });
      if (superseded()) {
        started.stop();
        return;
      }
      mic = started;
      showMicState(started);
    } catch (error) {
      if (superseded()) return;
      mic = null;
      const name = error instanceof Error ? error.name : 'unknown error';
      micState.textContent = `No microphone (${name}) — not scoring`;
      micState.className = 'mic-state off';
    }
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
    // One microphone, one singer, for now: the engine takes a list so a second
    // one is a settings change rather than an engine change.
    mics: [mic],
    settings,
    onFinish: (results) => { if (results[0]) showResult(results[0]); },
  });
  game.start();
}

/**
 * Stop singing and show the score so far. The line in progress is left
 * unsettled, so its bonus is not awarded for a line that was not finished.
 */
function endSongEarly(): void {
  if (!game) return;
  const result = game.result();
  game.stop();
  showResult(result, true);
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
  mic?.stop();
  mic = null;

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

function showResult(result: SongResult, stoppedEarly = false): void {
  game = null;
  mic?.stop();
  mic = null;
  if (currentSong) {
    const name = `${currentSong.artist} — ${currentSong.title}`;
    element('result-song').textContent = stoppedEarly ? `${name} · stopped early` : name;
  }
  element('result-rating').textContent = result.rating;
  element('result-total').textContent = result.total.toLocaleString('en-US');
  element('result-notes').textContent = result.notes.toLocaleString('en-US');
  element('result-golden').textContent = result.golden.toLocaleString('en-US');
  element('result-line').textContent = result.lineBonus.toLocaleString('en-US');
  showScreen('result');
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

/** Name the microphone in use. "Live" alone hid a Chrome quirk where it kept
 *  using the built-in one however the system default was set. */
function showMicState(active: Mic | null, problem?: string): void {
  const micState = element('mic-state');
  if (problem) {
    micState.textContent = problem;
    micState.className = 'mic-state off';
  } else {
    const name = active ? deviceName(active.label) : '';
    micState.textContent = name ? `Mic: ${name}` : 'Microphone live';
    micState.className = 'mic-state live';
  }
  updateMicVisibility();
}

/**
 * Switch microphone while a song is playing, so the picker in Settings is
 * usable in the moment rather than only before the next song.
 */
async function applyMicDevice(): Promise<void> {
  if (!game || settings.practice) return;
  mic?.stop();
  mic = null;
  game.setMic(null);
  try {
    const started = await new Mic().start({
      deviceId: settings.deviceId,
      echoCancellation: settings.echoCancellation,
      threshold: settings.threshold,
    });
    mic = started;
    game.setMic(started);
    showMicState(started);
  } catch (error) {
    const name = error instanceof Error ? error.name : 'unknown error';
    showMicState(null, `No microphone (${name})`);
  }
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

async function fillDevices(): Promise<void> {
  const select = element<HTMLSelectElement>('mic-device');
  select.textContent = '';
  const system = document.createElement('option');
  system.value = '';
  system.textContent = 'System default';
  select.append(system);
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
    for (const device of devices) {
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
  } catch { /* labels need permission; the default entry still works */ }

  // Chrome rotates device ids, and USB microphones get unplugged. A saved id
  // that is no longer offered would make getUserMedia reject with
  // OverconstrainedError on every song, so fall back to the system default.
  if (![...select.options].some((option) => option.value === settings.deviceId)) {
    settings.deviceId = '';
    saveSettings();
  }
  select.value = settings.deviceId;
}

function bindSettings(): void {
  const difficulty = element<HTMLSelectElement>('difficulty');
  const delay = element<HTMLInputElement>('delay');
  const threshold = element<HTMLInputElement>('threshold');
  const aec = element<HTMLInputElement>('aec');
  const showVideo = element<HTMLInputElement>('show-video');
  const practice = element<HTMLInputElement>('practice');
  const tuning = element<HTMLInputElement>('tuning-on');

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
    void applyMicDevice();            // take effect now, not next song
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
    mic?.setThreshold(settings.threshold);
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

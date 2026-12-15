import './style.css';
import { parseChart } from './parser';
import { Mic } from './mic';
import { MixPlayer } from './mix';
import { Take, mixWav, voiceWav } from './take';
import { TEST_LENGTH, clickTrack, findClicks } from './clicks';
import {
  DEFAULT_DELAY, DELAYS_KEY, MAX_DELAY, PITCH_LAG_SAMPLES,
  delayFor, outputName, parseDelays, setDelay,
} from './calibration';
import type { Delays } from './calibration';
import { bindLibrary } from './library';
import { canPick, forget, isLocal, loadLocal, localUrl, pick, remembered, reopen } from './local';
import type { Folder } from './local';
import { isPhone, isTouch } from './device';
import { IPAD_DEFAULTS, builtInMic, iosAudioNote, isAppleMobile } from './ios-audio';   // ios-audio hack
import { Game, noteName, playerColour } from './game';
import { reach, singable, spanOf } from './range';
import type { Reach, Span, Voice } from './range';
import { languagesOf, matches } from './search';
import { Room, qrSvg } from './room';
import { Shuffle, artistCounts, artistKey, isSolo, loadOrder, mainArtist, ordered, saveOrder } from './order';
import type { Order } from './order';
import type { RoomItem } from './room';
import { MANIFEST_VERSION } from './types';
import type { Difficulty, Manifest, Playback, Settings, SongEntry, SongResult } from './types';

const SETTINGS_KEY = 'sing.settings.v1';
const GAPS_KEY = 'sing.gaps.v1';
const BESTS_KEY = 'sing.best.v1';

const DEFAULTS: Settings = {
  deviceId: '', singerName: '', secondSinger: false, secondDeviceId: '',
  secondSingerName: '',
  difficulty: 1, micDelay: 60, threshold: 0.05, volume: 1, vocals: 1,
  monitor: 0,
  echoCancellation: true, showVideo: true, practice: false, tuning: false,
};

function loadSettings(): Settings {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}');
    if (typeof stored !== 'object' || stored === null) return { ...DEFAULTS };
    const saved = stored as Partial<Settings> & { preferInstrumental?: unknown };
    // Before the vocals slider there was a "start without the vocals" box.
    if (saved.vocals === undefined && typeof saved.preferInstrumental === 'boolean') {
      saved.vocals = saved.preferInstrumental ? 0 : 1;
    }
    delete saved.preferInstrumental;
    return { ...DEFAULTS, ...saved };
  } catch {
    return { ...DEFAULTS };
  }
}

/**
 * On a phone the speaker is a hand's width from the microphone, so the
 * singer's own recording is what the microphone hears best — and scores. So
 * songs start without the vocals, and without the video, which costs ~70 MB
 * a song and is a strip behind the staff in portrait anyway. Applied once,
 * over whatever was saved (Settings writes every field, so a phone that ever
 * saved has "vocals on" stored without anyone choosing it); after that,
 * Settings is the user's.
 */
function applyPhoneDefaults(loaded: Settings): Settings {
  if (!isPhone || loaded.phoneDefaults) return loaded;
  const applied = { ...loaded, vocals: 0, showVideo: false,
    echoCancellation: true, phoneDefaults: true };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(applied));
  } catch { /* a full or disabled store: they apply for this visit */ }
  return applied;
}

/** ios-audio hack: an iPad's defaults, applied once, like a phone's. */
function applyIpadDefaults(loaded: Settings): Settings {
  if (!isAppleMobile || isPhone || loaded.ipadDefaults) return loaded;
  const applied = { ...loaded, ...IPAD_DEFAULTS, ipadDefaults: true };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(applied));
  } catch { /* a full or disabled store: they apply for this visit */ }
  return applied;
}

const settings = applyIpadDefaults(applyPhoneDefaults(loadSettings()));
document.documentElement.classList.toggle('phone', isPhone);
document.documentElement.classList.toggle('touch', isTouch);
const saveSettings = (): void => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

/** What to tell someone to do to reach Settings: a key, or a button. */
const OPEN_SETTINGS = isTouch ? 'open Settings' : 'press S';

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
  // A song from a folder on this computer plays from the disk; see local.ts.
  localUrl(song.id, file) ?? `${SONGS_BASE}${encodeURIComponent(song.id)}/${encodeURIComponent(file)}`;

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
  // Nothing may be playing behind the list once the list is not what is on
  // screen: the sing screen has its own media, and two tracks at once is the
  // one thing nobody wants.
  if (name !== 'browse') stopPreview();
  for (const section of document.querySelectorAll<HTMLElement>('.screen')) {
    section.classList.toggle('active', section.id === name);
  }
  syncBackEntry();
  if (name === 'sing') {
    // A song starting is the end of any "not yet", and of the QR code.
    auto.held = false;
    const dialog = element<HTMLDialogElement>('room-dialog');
    if (dialog.open) dialog.close();
  }
  autoplay(true);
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
    const options = {
      deviceId: deviceIdFor(player),
      // Always on a phone: its speaker is right next to its microphone.
      echoCancellation: isPhone || settings.echoCancellation,
      threshold: settings.threshold,
      monitor: settings.monitor,
    };
    let mic = await new Mic().start(options);
    // ios-audio hack: a headset's microphone drops AirPods to their
    // phone-call link, so take the built-in one unless one was picked.
    const own = options.deviceId ? null : await builtInMic(mic.label);
    if (own) {
      mic.stop();
      mic = await new Mic().start({ ...options, deviceId: own });
    }
    return { mic, problem: null };
  } catch (error) {
    return { mic: null, problem: error instanceof Error ? error.name : 'unknown error' };
  }
}

/**
 * What a microphone failure means, and what to do about it.
 *
 * The screen used to show the raw DOMException name — "No microphone
 * (OverconstrainedError) — not scoring" — which is no use to anybody holding
 * a microphone in a living room. `short` is for the per-singer line, where
 * there is room for two words; `advice` is a sentence that can be acted on.
 */
function micTrouble(problem: string): { short: string; advice: string } {
  switch (problem) {
    case 'NotAllowedError': return {
      short: 'blocked',
      advice: isTouch
        ? 'The browser is blocking the microphone. Allow it in the site settings (the icon next to the address), then try again.'
        : 'Chrome is blocking the microphone. Click the camera icon in the address bar and allow it.',
    };
    case 'NotFoundError': return {
      short: 'none found',
      advice: `No microphone was found. Plug one in, then ${OPEN_SETTINGS}.`,
    };
    case 'OverconstrainedError': return {
      short: 'gone',
      advice: `That microphone is no longer there. ${isTouch ? 'Open Settings' : 'Press S'} and pick another.`,
    };
    case 'NotReadableError': return {
      short: 'in use',
      advice: `Another app is holding the microphone. Close it, then ${OPEN_SETTINGS}.`,
    };
    default: return {
      short: problem,
      advice: `The microphone could not be opened (${problem}). ${isTouch ? 'Open Settings' : 'Press S'} to pick another.`,
    };
  }
}

/* ------------------------- the delay, per device ------------------------ */

/** Measured delays, per output device: see calibration.ts. */
let delays: Delays = parseDelays(localStorage.getItem(DELAYS_KEY));

function saveDelays(): void {
  try {
    localStorage.setItem(DELAYS_KEY, JSON.stringify(delays));
  } catch { /* private mode: measured again next time */ }
}

/** What sound is playing on now, as far as the browser will say. */
let outputDevice = outputName([]);

async function refreshOutput(): Promise<void> {
  try {
    outputDevice = outputName(await navigator.mediaDevices.enumerateDevices());
  } catch { /* keep the last name */ }
}

/**
 * Set the mic delay to the one measured for the output in use. A device
 * never seen gets the default — except the very first, which inherits
 * whatever the slider was at before there was any measuring, so a delay
 * somebody set by hand is not thrown away. Returns a line worth showing when
 * the delay moved, else null.
 */
async function useOutputDelay(): Promise<string | null> {
  await refreshOutput();
  if (Object.keys(delays).length === 0) {
    delays = setDelay(delays, outputDevice, settings.micDelay);
    saveDelays();
  }
  const before = settings.micDelay;
  settings.micDelay = delayFor(delays, outputDevice) ?? DEFAULT_DELAY;
  if (settings.micDelay !== before) saveSettings();
  return settings.micDelay !== before ? `mic delay ${settings.micDelay} ms for ${outputDevice}` : null;
}

/**
 * What the microphones heard in the song being sung, or just sung: the result
 * screen offers it for download. Replaced when the next song starts, and
 * nowhere else — not saved, not uploaded.
 */
let take: Take | null = null;

/** Send one singer's microphone into the take, from now on. */
function recordMic(player: number, mic: Mic | null): void {
  const into = take;
  if (!into || !mic) return;
  into.reanchor(player);
  mic.record((pcm, at) => into.push(player, pcm, at, mic.contextTime, mic.sampleRate));
}

function stopMics(): void {
  for (const attempt of micAttempts) attempt.mic?.stop();
  micAttempts = [];
}

/* -------------------------------- bests -------------------------------- */

/** The best score this browser has seen for one song. */
interface Best {
  score: number;
  /** Who sang it, if they had given a name. */
  name: string;
  /** ISO date, so the card can say when without storing a format. */
  when: string;
}

/**
 * Best scores, by song id. Kept per browser, like the settings and the gap
 * corrections, which makes this "your best on this device" and not a household
 * leaderboard — three browsers share nothing. Validated on the way in: a
 * hand-edited or half-written store must not take the song list down with it.
 */
function loadBests(): Record<string, Best> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(BESTS_KEY) ?? '{}');
    if (typeof stored !== 'object' || stored === null) return {};
    const out: Record<string, Best> = {};
    for (const [id, value] of Object.entries(stored as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) continue;
      const row = value as Record<string, unknown>;
      const score = row.score;
      if (typeof score !== 'number' || !Number.isFinite(score) || score <= 0) continue;
      out[id] = {
        score: Math.round(score),
        name: typeof row.name === 'string' ? row.name.slice(0, 16) : '',
        when: typeof row.when === 'string' ? row.when.slice(0, 10) : '',
      };
    }
    return out;
  } catch {
    return {};
  }
}

let bests = loadBests();

/**
 * Record a run, if it deserves to be recorded: the song has to have been sung
 * through, and by somebody the app could actually hear, or the table fills up
 * with the zeroes of practice runs and dead microphones.
 *
 * Returns what the card should say about it.
 */
function recordBest(
  song: SongEntry,
  results: SongResult[],
  heard: boolean[],
  stoppedEarly: boolean,
): { previous: Best | null; beaten: boolean; score: number } | null {
  if (stoppedEarly) return null;
  const scored = results
    .map((result, player) => ({ result, player }))
    .filter(({ player }) => heard[player] !== false);
  if (scored.length === 0) return null;

  const winner = scored.reduce((a, b) => (b.result.total > a.result.total ? b : a));
  const score = winner.result.total;
  if (score <= 0) return null;
  const previous = bests[song.id] ?? null;
  const beaten = previous === null || score > previous.score;
  if (beaten) {
    bests = {
      ...bests,
      [song.id]: {
        score,
        name: chosenName(winner.player),
        when: new Date().toISOString().slice(0, 10),
      },
    };
    try {
      localStorage.setItem(BESTS_KEY, JSON.stringify(bests));
    } catch { /* a full or disabled store must not spoil the song */ }
  }
  return { previous, beaten, score };
}

/** The line under the totals: is this the best this song has had here? */
function showBest(song: SongEntry | null, record: ReturnType<typeof recordBest>): void {
  const line = element('result-best');
  if (!song || !record) {
    line.hidden = true;
    return;
  }
  line.hidden = false;
  const { previous, beaten, score } = record;
  const who = (best: Best): string => (best.name ? ` by ${best.name}` : '');
  if (previous === null) {
    line.textContent = `First score for this song: ${number(score)} to beat.`;
  } else if (beaten) {
    line.textContent = `New best — ${number(score - previous.score)} up on ${number(previous.score)}${who(previous)}.`;
  } else {
    line.textContent = `Best here: ${number(previous.score)}${who(previous)}.`;
  }
  line.classList.toggle('new-best', beaten);
}

/* -------------------------------- queue -------------------------------- */

/**
 * Who is singing next. Never saved: the evening is its lifetime, and a queue
 * from last Saturday turning up on a Tuesday would be worse than no queue.
 *
 * With a room open (room.ts) the server holds it, so that phones can add to
 * it; this array is then just the latest copy, replaced whole whenever the
 * room says it changed. Without one it lives here, in the tab, as it always
 * did.
 */
interface Queued {
  song: SongEntry;
  /** Whoever queued it from their phone; null when it was queued here. */
  by: string | null;
  /** Its number in the room's queue, or null when there is no room. */
  entry: number | null;
}
const queue: Queued[] = [];
let room: Room | null = null;
/** The highest entry seen, to tell a song just added from a phone. */
let lastEntry = 0;

function enqueue(song: SongEntry): void {
  if (queue.some((queued) => queued.song.id === song.id)) {
    game?.toast('already in the queue');
    element('preview-hint').textContent = isTouch
      ? 'already queued · tap it to sing it now'
      : 'already queued · Enter to sing it now';
    return;
  }
  if (room) {
    // The room answers with the new queue, which redraws everything.
    void room.add(song.id).catch(() => game?.toast('could not reach the queue'));
    return;
  }
  queue.push({ song, by: null, entry: null });
  queueChanged();
}

function dequeue(item: Queued): void {
  if (room && item.entry !== null) {
    void room.drop(item.entry).catch(() => game?.toast('could not reach the queue'));
    return;
  }
  const at = queue.indexOf(item);
  if (at >= 0) queue.splice(at, 1);
  queueChanged();
}

/** Sing the next song in the queue; startSong takes it off. */
function startNextUp(): void {
  const next = queue[0];
  if (next) void startSong(next.song);
}

/**
 * A song being sung leaves the queue, however it was started: by its turn
 * coming, by clicking it in the strip to jump the queue, or from its card.
 */
function takeFromQueue(song: SongEntry): void {
  const at = queue.findIndex((queued) => queued.song.id === song.id);
  if (at < 0) return;
  const [item] = queue.splice(at, 1);
  // Not worth a toast if the server missed it: its next word on the queue
  // brings the song back, to be taken out by hand.
  if (room && item?.entry != null) void room.take(item.entry).catch(() => {});
  queueChanged();
}

/** The room's queue as last heard, to be read again when the song list grows. */
let roomItems: RoomItem[] = [];
/** Songs the room has queued that this tab's list lacks: a reload is on its
 *  way for those in `reloading`; those still missing after it are not in the
 *  library at all (deleted since, say) and are taken out of the room. */
const unknown = { reloading: new Set<string>(), missing: new Set<string>() };

/** The room's queue, as the server has it now. */
function roomQueue(items: RoomItem[]): void {
  roomItems = items;
  const byId = new Map(songs.map((song) => [song.id, song]));
  queue.length = 0;
  let reload = false;
  for (const item of items) {
    const song = byId.get(item.id);
    if (song) {
      queue.push({ song, by: item.by, entry: item.entry });
    } else if (isLocal() || unknown.missing.has(item.id)) {
      // (From a folder of one's own there is nothing to read again: the
      // folder is the list.)
      // Not even after a reload: nobody can sing it, so out it goes rather
      // than sit at the head of the queue on every phone.
      if (room) void room.drop(item.entry).catch(() => {});
    } else if (!unknown.reloading.has(item.id)) {
      unknown.reloading.add(item.id);
      reload = true;
    }
  }
  // The room knows a song this tab does not: the library has most likely
  // grown since the list was loaded, and a phone has queued one of the new
  // ones. Left out, it would stay in the room's queue for good: on the
  // phones, never sung.
  if (reload) {
    void reloadSongs().then((loaded) => {
      // Only a list actually read again proves a song is not in it: a failed
      // reload leaves them to be tried on the room's next word.
      for (const id of unknown.reloading) if (loaded) unknown.missing.add(id);
      unknown.reloading.clear();
      if (room) roomQueue(roomItems);
    });
  }
  // Say so on the singing screen, where the strip cannot be seen.
  const fresh = items.filter((item) => item.entry > lastEntry && item.by);
  lastEntry = Math.max(lastEntry, ...items.map((item) => item.entry));
  for (const item of fresh) game?.toast(`${item.by} queued ${item.title}`);
  queueChanged(new Set(fresh.map((item) => item.entry)));
}

/** A queued song as the banner and the score card name it: whose, too. */
function queuedLabel({ song, by }: Queued): string {
  return `${song.artist} — ${song.title}${by ? ` · ${by}` : ''}`;
}

function queueChanged(fresh: Set<number> = new Set()): void {
  renderQueue(fresh);
  renderGrid();
  if (element('result').classList.contains('active')) renderNextUp();
  // Somebody new in the queue overrides "not yet": they want to sing.
  if (queue.length > auto.heldAt) auto.held = false;
  auto.heldAt = queue.length;
  autoplay();
}

/* ------------------------------- autoplay ------------------------------- */

/**
 * A queue nobody acts on is the room adding songs and nothing happening. So
 * with something queued and the TV idle — the song list, or the score card —
 * the next song starts by itself after a countdown. Anybody using the
 * keyboard or mouse restarts the countdown: someone is choosing, and a song
 * must not start under their hands. "Not yet" holds it until somebody else
 * queues a song or a song starts.
 *
 * Browsers refuse to play sound on a page nobody has clicked or typed on
 * since it loaded. Then the countdown runs out to "Start now" instead of
 * starting a song that would sit there silent.
 */
const AUTO_SECONDS = { browse: 10, result: 20 } as const;
const auto = {
  /** When the countdown runs out, in performance.now() time; 0 when none is running. */
  deadline: 0,
  /** How long it is from the top, in ms, for the bar. */
  length: 0,
  /** The interval redrawing the banner; 0 when none. */
  timer: 0,
  /** "Not yet" was pressed. */
  held: false,
  /** The queue's length when last looked at: growing past it ends "not yet". */
  heldAt: 0,
};

function autoScreen(): 'browse' | 'result' | null {
  if (isPhone || queue.length === 0 || auto.held || songsStarting > 0) return null;
  // A tab nobody is looking at must not start singing, microphone and all.
  if (document.visibilityState === 'hidden') return null;
  // Settings and Add songs stop it. The QR code does not: it is up so that
  // people can queue, and the countdown says so inside it.
  if (document.querySelector('dialog[open]:not(#room-dialog)')) return null;
  if (element('browse').classList.contains('active')) return 'browse';
  if (element('result').classList.contains('active')) return 'result';
  return null;
}

/** May this page start sound without a click? Unknown means yes. */
function mayPlay(): boolean {
  const activation = (navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation;
  return activation?.hasBeenActive ?? true;
}

/** Start, keep or stop the countdown; `restart` begins it again from the top. */
function autoplay(restart = false): void {
  const where = autoScreen();
  if (where === null) {
    stopCountdown();
    return;
  }
  if (auto.deadline === 0 || restart) {
    auto.length = AUTO_SECONDS[where] * 1000;
    auto.deadline = performance.now() + auto.length;
  }
  if (!auto.timer) auto.timer = window.setInterval(autoTick, 250);
  autoTick();
}

function stopCountdown(): void {
  auto.deadline = 0;
  window.clearInterval(auto.timer);
  auto.timer = 0;
  element('autoplay').hidden = true;
  element('room-dialog-next').hidden = true;
}

/** Redraw the banner, and start the song once the countdown has run out. */
function autoTick(): void {
  const next = queue[0];
  if (!next || autoScreen() === null) {
    stopCountdown();
    return;
  }
  const left = auto.deadline - performance.now();
  const when = left > 0 ? `starts in ${Math.ceil(left / 1000)}` : 'ready — Start now';
  element('autoplay').hidden = false;
  element('autoplay-song').textContent = queuedLabel(next);
  element('autoplay-when').textContent = when;
  element('autoplay-bar').style.transform = `scaleX(${Math.max(0, left) / auto.length})`;
  // The banner is behind the QR dialog when that is open: it says it too.
  const inDialog = element('room-dialog-next');
  inDialog.hidden = false;
  inDialog.textContent = `Up next: ${queuedLabel(next)} · ${when}`;
  if (left > 0 || !mayPlay()) return;
  // Time's up: put the countdown away first. startSong then holds it off
  // (songsStarting) until the song is on screen.
  stopCountdown();
  startNextUp();
}

function holdAutoplay(): void {
  auto.held = true;
  auto.heldAt = queue.length;
  autoplay();
}

function renderQueue(fresh: Set<number> = new Set()): void {
  const strip = element('queue');
  strip.hidden = queue.length === 0;
  strip.textContent = '';
  if (queue.length === 0) return;

  const label = document.createElement('span');
  label.className = 'queue-label';
  label.textContent = 'Up next';
  strip.append(label);

  queue.forEach((item, index) => {
    const { song } = item;
    const chip = document.createElement('span');
    chip.className = item.entry !== null && fresh.has(item.entry) ? 'queued fresh' : 'queued';
    const position = document.createElement('b');
    position.textContent = String(index + 1);
    // The song itself is a button: sing this one now, out of turn.
    const name = document.createElement('button');
    name.className = 'queued-sing';
    name.title = `Sing ${song.title} now`;
    name.textContent = `${song.artist} — ${song.title}`;
    name.addEventListener('click', () => void startSong(song));
    chip.append(position, name);
    if (item.by) {
      const who = document.createElement('i');
      who.className = 'queued-by';
      who.textContent = item.by;
      chip.append(who);
    }
    const drop = document.createElement('button');
    drop.className = 'drop';
    drop.title = `Take ${song.title} out of the queue`;
    drop.setAttribute('aria-label', drop.title);
    drop.textContent = '×';
    drop.addEventListener('click', () => dequeue(item));
    chip.append(drop);
    strip.append(chip);
  });
}

/* --------------------------------- room --------------------------------- */

/**
 * Open this tab's room and show its QR code, so phones can add songs. Not on
 * a phone: a phone singing on its own has no room to share. Quietly nothing
 * when there is no room server.
 */
async function openRoom(): Promise<void> {
  if (isPhone) return;
  // No room server yet — it is restarting mid-deploy, say: keep asking,
  // quietly and less and less often, so the QR code turns up by itself.
  for (let wait = 5000; room === null; wait = Math.min(wait * 2, 60_000)) {
    room = await openOnce();
    if (room === null) await new Promise((done) => window.setTimeout(done, wait));
  }
}

function openOnce(): Promise<Room | null> {
  return Room.open(
    (items, opened) => {
      if (shownRoom !== opened.code) {
        showRoom(opened);
        // A room's first queue is not news: it is the one carried over, or
        // the one a reload found. And a new room numbers its entries from 1
        // again, so what counted as new in the old one no longer applies.
        lastEntry = Math.max(0, ...items.map((item) => item.entry));
      }
      roomQueue(items);
    },
    () => queue.map((item) => item.song.id),
    // From a folder on this computer the room is told the songs' names:
    // the server has never heard of them, and the phones pick from these.
    () => (isLocal() ? songs : null),
  );
}

let shownRoom = '';

function showRoom(opened: Room): void {
  shownRoom = opened.code;
  const svg = qrSvg(opened.url);
  for (const where of ['room', 'room-dialog', 'result-room', 'pause-room']) {
    element(`${where}-qr`).innerHTML = svg;
    element(`${where}-code`).textContent = opened.code;
  }
  element('room-dialog-url').textContent = opened.url.replace(/^https?:\/\//, '');
  element('room-badge').hidden = false;
  element('result-room').hidden = false;
}

/* ------------------------------- browser ------------------------------- */

/** What the search box holds, trimmed and lowercased. */
let searchTerm = '';
/** The songs the grid is showing, in the order it shows them. */
let shown: SongEntry[] = [];
/** The preselected song's id, or null when nothing is preselected. */
let selectedId: string | null = null;
/** Its card, kept so moving the selection does not walk the whole grid. */
let selectedCard: HTMLElement | null = null;

/** Every language in the library, with how many songs are in it, most first. */
function languageCounts(): { name: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const song of songs) {
    for (const name of new Set(languagesOf(song))) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  return [...counts]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * The languages asked for. Empty means every language, which is the default
 * and what the "All" chip goes back to. More than one is allowed on purpose:
 * a room that sings in English and Spanish wants both and nothing else.
 */
const chosenLanguages = new Set<string>();

function chip(label: string, on: boolean, count: number | null): HTMLButtonElement {
  const button = document.createElement('button');
  button.className = on ? 'chip on' : 'chip';
  button.setAttribute('aria-pressed', String(on));
  button.textContent = label;
  if (count !== null) {
    const badge = document.createElement('small');
    badge.textContent = String(count);
    button.append(badge);
  }
  return button;
}

/** Whether the language chips are out. Folded away they are one chip that
 *  says what is chosen: picked once in a while, not worth a screenful. */
let languagesOpen = false;

/** What the folded chip says: "Language", or what is chosen. */
function languageSummary(): string {
  const chosen = [...chosenLanguages];
  if (chosen.length === 0) return 'Language';
  return chosen.length === 1 ? chosen[0] ?? '' : `${chosen[0]} +${chosen.length - 1}`;
}

function renderLanguages(): void {
  const row = element('languages');
  row.textContent = '';
  const languages = languageCounts();
  // One language in the whole library: there is nothing to choose between.
  if (languages.length < 2) return;

  const toggle = chip(`${languageSummary()} ${languagesOpen ? '▴' : '▾'}`, chosenLanguages.size > 0, null);
  toggle.classList.add('lang-toggle');
  toggle.removeAttribute('aria-pressed');
  toggle.removeAttribute('aria-pressed');
  toggle.setAttribute('aria-expanded', String(languagesOpen));
  toggle.addEventListener('click', () => {
    languagesOpen = !languagesOpen;
    renderLanguages();
  });
  row.append(toggle);
  if (!languagesOpen) return;

  // "All" is a choice made, so it folds them away again.
  const all = chip('All', chosenLanguages.size === 0, null);
  all.addEventListener('click', () => {
    chosenLanguages.clear();
    languagesOpen = false;
    renderLanguages();
    renderGrid();
  });
  row.append(all);

  for (const { name, count } of languages) {
    const button = chip(name, chosenLanguages.has(name), count);
    button.addEventListener('click', () => {
      if (chosenLanguages.has(name)) chosenLanguages.delete(name);
      else chosenLanguages.add(name);
      renderLanguages();
      renderGrid();
    });
    row.append(button);
  }
}

/* ------------------------------ voice range ----------------------------- */

/** The notes the detector itself covers, C2 to C6 — see `scorer.ts`. Offering
 *  anything outside that would be offering to match something it cannot
 *  hear. The note namer counts halftones from C2, hence the subtraction. */
const VOICE_FLOOR = 36;
const VOICE_CEILING = 84;
const midiName = (midi: number): string => noteName(midi - VOICE_FLOOR);

let voiceLow: number | null = null;
let voiceHigh: number | null = null;
/** Semitones of give at each end. Two is about a comfortable stretch. */
let voiceSlack = 2;
let anyOctave = false;

/** The range being asked for, or null while neither end has been set. */
function chosenVoice(): Voice | null {
  if (voiceLow === null && voiceHigh === null) return null;
  return {
    low: voiceLow ?? Number.NEGATIVE_INFINITY,
    high: voiceHigh ?? Number.POSITIVE_INFINITY,
  };
}

/** How a song sits in the chosen range, or null when none is chosen. */
function songReach(song: SongEntry): Reach | null {
  const voice = chosenVoice();
  return voice ? reach(spanOf(song), voice, anyOctave) : null;
}

/** How the chosen range reads in words, for the empty screen. */
function voiceWords(): string {
  if (voiceLow !== null && voiceHigh !== null) return `${midiName(voiceLow)}–${midiName(voiceHigh)}`;
  if (voiceLow !== null) return `${midiName(voiceLow)} and up`;
  if (voiceHigh !== null) return `${midiName(voiceHigh)} and down`;
  return '';
}

function fillNotes(select: HTMLSelectElement, chosen: number | null): void {
  select.textContent = '';
  const any = document.createElement('option');
  any.value = '';
  any.textContent = 'Any';
  select.append(any);
  for (let midi = VOICE_FLOOR; midi <= VOICE_CEILING; midi += 1) {
    const option = document.createElement('option');
    option.value = String(midi);
    option.textContent = midiName(midi);
    select.append(option);
  }
  select.value = chosen === null ? '' : String(chosen);
}

/**
 * The range row. Two selects reading "Any" and nothing else until one of them
 * is used: the give-and-take, the octave switch and the way out only mean
 * something once there is a range to apply them to.
 */
function renderVoice(): void {
  const on = chosenVoice() !== null;
  fillNotes(element<HTMLSelectElement>('range-low'), voiceLow);
  fillNotes(element<HTMLSelectElement>('range-high'), voiceHigh);
  const slack = element<HTMLSelectElement>('range-slack');
  slack.value = String(voiceSlack);
  slack.hidden = !on;
  const octave = element<HTMLButtonElement>('range-octave');
  octave.hidden = !on;
  octave.className = anyOctave ? 'chip on' : 'chip';
  octave.setAttribute('aria-pressed', String(anyOctave));
  element('range-clear').hidden = !on;
  element('voice').dataset.on = on ? 'yes' : 'no';
}

function clearVoice(): void {
  voiceLow = null;
  voiceHigh = null;
  anyOctave = false;
}

/** A song's range, held inside what the pickers can offer. */
function voiceSpanOf(song: SongEntry): Span {
  const span = spanOf(song);
  const held = (midi: number): number => Math.max(VOICE_FLOOR, Math.min(VOICE_CEILING, midi));
  return { low: held(span.low), high: held(span.high) };
}

/** Is the list narrowed to exactly this song's range? */
function rangeIsFrom(song: SongEntry): boolean {
  const span = voiceSpanOf(song);
  return voiceLow === span.low && voiceHigh === span.high;
}

/**
 * Take a song's own range as the voice: the honest way to ask "what else can
 * I sing?", since the song you just got through is the one piece of evidence
 * about your range that nobody has to guess at.
 *
 * Pressing it again on the same song puts the whole library back. The key
 * that narrows the list is the key that widens it: hunting for the way out
 * of a filter you have just turned on is nobody's idea of a good time.
 */
function voiceFromSong(song: SongEntry): void {
  if (rangeIsFrom(song)) {
    clearVoice();
  } else {
    const span = voiceSpanOf(song);
    voiceLow = span.low;
    voiceHigh = span.high;
  }
  renderVoice();
  showRangeButton(song);
  renderGrid();
}

/** Light the ≈ button while the list is narrowed to this song's range. */
function showRangeButton(song: SongEntry): void {
  const button = element<HTMLButtonElement>('preview-range');
  const on = rangeIsFrom(song);
  button.className = on ? 'chip icon on' : 'chip icon';
  button.setAttribute('aria-pressed', String(on));
  button.title = on
    ? 'Back to the whole library (Shift+R)'
    : "Songs that fit inside this one's range (Shift+R)";
}

/**
 * Did the keyboard put the focus here, rather than the mouse? That is exactly
 * what `:focus-visible` means. Browsers that have never heard of it throw on
 * the selector, and for them every focus counts — the old behaviour.
 */
function keyboardFocus(card: HTMLElement): boolean {
  try {
    return card.matches(':focus-visible');
  } catch {
    return true;
  }
}

/** Does this song pass the chips and the search box? */
function wanted(song: SongEntry): boolean {
  if (chosenLanguages.size > 0
    && !languagesOf(song).some((name) => chosenLanguages.has(name))) return false;
  const voice = chosenVoice();
  if (voice && !singable(spanOf(song), voice, voiceSlack, anyOctave)) return false;
  if (!searchTerm) return true;
  return matches(song, searchTerm);
}

function songCard(song: SongEntry, index: number): HTMLButtonElement {
  const card = document.createElement('button');
  card.className = song.id === selectedId ? 'card selected' : 'card';
  if (song.id === selectedId) selectedCard = card;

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
  // M can take the vocals out of this one. An icon, not a word: the card is
  // narrow, and "no-vocals" broke across two lines of it.
  if (song.instrumental) {
    const badge = document.createElement('span');
    badge.className = 'no-vocals-icon';
    badge.title = 'No-vocals version: press M while singing';
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', 'has a no-vocals version');
    tags.append(badge);
  }
  // The range this chart asks for, so somebody can pick a song they can
  // actually reach. minTone/maxTone were parsed, carried in the manifest, and
  // read by nothing. Chart tone 0 is middle C (MIDI 60); the note namer counts
  // from C2 (MIDI 36), hence the 24.
  if (song.minTone + 24 >= 0) {
    const range = document.createElement('span');
    range.textContent = `${noteName(song.minTone + 24)}–${noteName(song.maxTone + 24)}`;
    tags.append(range);
  }
  // Reachable, but only once it moves: worth saying on the card, or "any
  // octave" would quietly list songs nobody can sing as written.
  const octaves = songReach(song)?.octaves ?? 0;
  if (octaves !== 0) {
    const shift = document.createElement('span');
    const way = octaves < 0 ? 'down' : 'up';
    shift.textContent = Math.abs(octaves) === 1
      ? `an octave ${way}`
      : `${Math.abs(octaves)} octaves ${way}`;
    tags.append(shift);
  }
  // Half the words of a duet are the other singer's part, and this app sings
  // the first one. Better said on the card than discovered mid-song.
  if (song.players > 1) {
    const duet = document.createElement('span');
    duet.textContent = 'duet (part 1)';
    tags.append(duet);
  }
  const best = bests[song.id];
  if (best) {
    const badge = document.createElement('span');
    badge.textContent = `best ${number(best.score)}`;
    tags.append(badge);
  }

  const place = queue.findIndex((queued) => queued.song.id === song.id);
  if (place >= 0) {
    const badge = document.createElement('span');
    badge.className = 'queued-at';
    badge.textContent = String(place + 1);
    badge.title = `${place + 1} in the queue`;
    card.append(badge);
  }

  card.append(image, meta);
  // Tabbing to a card preselects it, so the selection is always whatever the
  // browser thinks is focused — there is never a second, invisible cursor. A
  // *mouse* focus is left alone: the click below decides for itself, and this
  // listener would otherwise have preselected the card before it ran.
  card.addEventListener('focus', () => {
    if (keyboardFocus(card)) select(index);
  });
  // The mouse works the way the keys do: one click preselects the song and
  // starts it playing behind the list, a second one sings it. So does Enter on
  // a focused card, which the browser delivers here as a click.
  card.addEventListener('click', () => {
    lastPick = 'click';
    if (song.id === selectedId) void startSong(song);
    else select(index);
  });
  return card;
}

/**
 * Nothing matched. An empty grid said it only through "0 of 137 songs" in 13px
 * grey, and with chips on you could not tell whether it was the search or the
 * language filter that had emptied the room.
 */
function nothingFound(): HTMLElement {
  const empty = document.createElement('div');
  empty.className = 'empty';
  const languages = [...chosenLanguages].join(' and ');
  const voice = voiceWords();
  const said = document.createElement('p');
  said.textContent = voice && !searchTerm && !languages
    ? `Nothing in this library sits in ${voice}${anyOctave ? ', even an octave away' : ''}.`
    : searchTerm && languages
      ? `Nothing matches “${searchTerm}” in ${languages}.`
      : searchTerm ? `Nothing matches “${searchTerm}”.`
        : `No songs in ${languages || 'this library'}.`;
  const clear = document.createElement('button');
  clear.textContent = 'Clear the search and the filters';
  clear.addEventListener('click', () => {
    chosenLanguages.clear();
    clearVoice();
    searchTerm = '';
    element<HTMLInputElement>('search').value = '';
    renderLanguages();
    renderVoice();
    renderGrid();
  });
  empty.append(said, clear);
  return empty;
}

/* --------------------------------- order -------------------------------- */

const ORDER_KEY = 'sing.order.v1';

/** How the list is laid out: see order.ts. */
const order: Order = loadOrder(ORDER_KEY);
const shuffle = new Shuffle();

/** An artist's heading in the grouped list: tapping it shows only them. */
function artistHead(song: SongEntry, count: number): HTMLButtonElement {
  const head = document.createElement('button');
  head.className = 'artist-head';
  head.tabIndex = -1;                  // the arrows go from song to song
  const name = document.createElement('span');
  name.textContent = mainArtist(song);
  const many = document.createElement('small');
  many.textContent = count === 1 ? '1 song' : `${count} songs`;
  head.append(name, many);
  const art = song.cover ?? song.background;
  if (art) head.style.setProperty('--cover', `url("${new URL(songUrl(song, art), location.href).href.replace(/"/g, '%22')}")`);
  head.title = `Only ${mainArtist(song)}`;
  head.addEventListener('click', () => {
    const search = element<HTMLInputElement>('search');
    search.value = `${mainArtist(song)} - `;
    searchTerm = search.value.trim().toLowerCase();
    renderGrid();
  });
  return head;
}

/** The heading over the artists with one song each, at the end. */
function othersHead(count: number): HTMLElement {
  const head = document.createElement('div');
  head.className = 'artist-head others';
  const name = document.createElement('span');
  name.textContent = 'One song each';
  const many = document.createElement('small');
  many.textContent = count === 1 ? '1 song' : `${count} songs`;
  head.append(name, many);
  return head;
}

function renderOrder(): void {
  const az = element('order-az');
  az.setAttribute('aria-pressed', String(!order.shuffle));
  az.classList.toggle('on', !order.shuffle);
  az.textContent = order.reverse ? 'Z–A' : 'A–Z';
  az.title = order.shuffle ? 'In order' : order.reverse ? 'Z to A — press for A to Z' : 'A to Z — press for Z to A';
  element('order-shuffle').setAttribute('aria-pressed', String(order.shuffle));
  element('order-shuffle').classList.toggle('on', order.shuffle);
  element('order-artist').setAttribute('aria-pressed', String(order.byArtist));
  element('order-artist').classList.toggle('on', order.byArtist);
}

function bindOrder(): void {
  const save = (): void => saveOrder(ORDER_KEY, order);
  // From Shuffle, back into order; already in order, the other way round.
  element('order-az').addEventListener('click', () => {
    if (order.shuffle) order.shuffle = false;
    else order.reverse = !order.reverse;
    save();
    renderOrder();
    renderGrid();
    window.scrollTo({ top: 0 });
  });
  // Off → on shuffles; on, a press deals a new mix: A–Z is the way back.
  element('order-shuffle').addEventListener('click', () => {
    if (order.shuffle) shuffle.deal();
    else order.shuffle = true;
    save();
    renderOrder();
    renderGrid();
    window.scrollTo({ top: 0 });
  });
  element('order-artist').addEventListener('click', () => {
    order.byArtist = !order.byArtist;
    save();
    renderOrder();
    renderGrid();
  });
  renderOrder();
}

/** The cards on screen, in `shown`'s order: the grid also holds headings. */
let cards: HTMLElement[] = [];

function renderGrid(): void {
  shown = ordered(songs.filter(wanted), order, shuffle);
  selectedCard = null;
  // A list that is being searched or filtered is being looked at, not rested
  // on; `clearSelection` below puts it away for good if the song has gone.
  element('browse').classList.remove('resting');

  const grid = element('grid');
  grid.textContent = '';
  grid.classList.toggle('grouped', order.byArtist);
  cards = [];
  const counts = artistCounts(shown);
  const solo = (song: SongEntry): boolean => isSolo(song, counts);
  for (const [index, song] of shown.entries()) {
    const previous = shown[index - 1];
    if (order.byArtist && solo(song)) {
      if (!previous || !solo(previous)) grid.append(othersHead(shown.length - index));
    } else if (order.byArtist && (!previous || artistKey(previous) !== artistKey(song))) {
      grid.append(artistHead(song, counts.get(artistKey(song)) ?? 0));
    }
    const card = songCard(song, index);
    cards.push(card);
    grid.append(card);
  }
  if (shown.length === 0) grid.append(nothingFound());

  element('count').textContent = `${shown.length} of ${songs.length} songs`;

  // A song that has just been filtered or searched away cannot stay
  // preselected: there is nothing on screen to point at any more.
  if (selectedId !== null && selectedCard === null) clearSelection();
}

/* ------------------------------ preselection ----------------------------- */

/**
 * How long the arrows have to settle before the preview loads. Holding an
 * arrow down across a row of covers should not start twenty downloads.
 */
const PREVIEW_DELAY_MS = 420;
/**
 * How long the selection has to rest before the rest of the list fades back.
 * A little after the preview starts, so the music and the dimming read as one
 * thing rather than two.
 */
const REST_DELAY_MS = 900;
/** Seconds of run-up before the first word, so the preview does not open
 *  mid-syllable. */
const PREVIEW_LEAD_IN = 1.5;
const PREVIEW_VOLUME = 0.8;
const PREVIEW_FADE_MS = 700;
/** How far the preview's video may drift from its audio before it is nudged. */
const PREVIEW_SYNC_SLACK = 0.5;

let previewTimer: ReturnType<typeof setTimeout> | null = null;
let restTimer: ReturnType<typeof setTimeout> | null = null;
let previewFade: ReturnType<typeof setInterval> | null = null;
/** Bumped by every start and stop, so a load that is no longer wanted can
 *  tell, exactly as `startToken` does for songs. */
let previewToken = 0;
/** The song the preview is playing or loading, if any. */
let previewing: SongEntry | null = null;
/** The mixer, while the preview plays a song at 30% vocals. */
let previewMix: MixPlayer | null = null;
/** Keeps the preview's video with the mixer, which has no timeupdate. */
let previewMixSync: ReturnType<typeof setInterval> | null = null;

function closePreviewMix(): void {
  if (previewMixSync !== null) clearInterval(previewMixSync);
  previewMixSync = null;
  previewMix?.close();
  previewMix = null;
}
/** How the last preselection was made, so the bar can say "Enter" to someone
 *  on the keys and "click again" to someone with a mouse. */
let lastPick: 'key' | 'click' = 'key';

/**
 * The card above or below, by where the cards are on screen: grouped by
 * artist, a short group leaves its row half empty, so the next row is not a
 * fixed number of songs on. The nearest row in that direction, then the card
 * in it nearest across; staying put when there is none.
 */
function rowStep(index: number, direction: 1 | -1): number {
  const here = cards[index]?.getBoundingClientRect();
  if (!here) return index;
  // Centres, and half a card of slack: the selected card is scaled up, so
  // its edges are not where its row's are.
  const middle = here.left + here.width / 2;
  const level = here.top + here.height / 2;
  const slack = here.height / 2;
  let nearestRow = Infinity;
  const gaps = cards.map((card) => {
    const box = card.getBoundingClientRect();
    const centre = box.top + box.height / 2;
    const gap = direction > 0 ? centre - level : level - centre;
    if (gap > slack) nearestRow = Math.min(nearestRow, gap);
    return { gap, across: Math.abs(box.left + box.width / 2 - middle) };
  });
  let best = index;
  let bestAcross = Infinity;
  gaps.forEach(({ gap, across }, i) => {
    if (gap > slack && gap - nearestRow < slack && across < bestAcross) {
      best = i;
      bestAcross = across;
    }
  });
  return best;
}

/** How many covers the grid is laying out per row, for the up and down keys. */
function gridColumns(): number {
  const columns = getComputedStyle(element('grid')).gridTemplateColumns;
  return Math.max(1, columns.split(' ').filter((part) => part.length > 0).length);
}

/**
 * Bring the list back, and settle on the preselected song again once the
 * arrows have stopped: the other covers fade out, leaving the song on deck and
 * the video playing behind it. Any movement calls this, so resting can never
 * get in the way of finding something.
 */
function restSoon(): void {
  // Fading every cover out with nothing preselected would leave an empty
  // screen, which is what a scroll with no selection would otherwise do.
  if (selectedId === null) {
    stopResting();
    return;
  }
  const browse = element('browse');
  browse.classList.remove('resting');
  if (restTimer !== null) clearTimeout(restTimer);
  restTimer = setTimeout(() => browse.classList.add('resting'), REST_DELAY_MS);
}

/** Keep the whole list up: nothing is preselected to rest on. */
function stopResting(): void {
  element('browse').classList.remove('resting');
  if (restTimer !== null) clearTimeout(restTimer);
  restTimer = null;
}

function selectedIndex(): number {
  return selectedId === null ? -1 : shown.findIndex((song) => song.id === selectedId);
}

/**
 * Preselect a song: mark its card, bring it into view, and — once the arrows
 * have settled — start playing it quietly behind the list, so a song can be
 * heard before anyone commits to singing it.
 */
function select(index: number): void {
  const song = shown[index];
  if (!song) return;
  const card = cards[index];
  if (!(card instanceof HTMLElement)) return;

  restSoon();
  if (song.id !== selectedId) {
    selectedCard?.classList.remove('selected');
    selectedCard = card;
    card.classList.add('selected');
    selectedId = song.id;
    vocalsChoice = null;         // a new song starts the way Settings says
    schedulePreview(song);
  }
  // Even when it was already the selection: an arrow key means "show me this".
  card.focus({ preventScroll: true });
  card.scrollIntoView({ block: 'nearest' });
}

function clearSelection(): void {
  stopResting();
  selectedCard?.classList.remove('selected');
  selectedCard = null;
  selectedId = null;
  stopPreview();
}

/** Sing whatever is preselected. */
function startSelected(): void {
  const song = shown[selectedIndex()];
  if (song) void startSong(song);
}

/**
 * Line up a song to be played behind the list. The bar names it at once, so
 * the arrows feel immediate, but the track itself waits for them to settle.
 */
function schedulePreview(song: SongEntry): void {
  stopPreview();
  showPreviewBar(song);
  previewTimer = setTimeout(() => void startPreview(song), PREVIEW_DELAY_MS);
}

/**
 * Where to open the preview: just before the singing starts. `gap` is where
 * the chart's beat zero lands, which in nearly every chart is the first word,
 * so this skips the intro and goes straight to the part that tells you which
 * song this is. `#START`, where the library says a song's own playback should
 * begin, wins if it is later.
 */
function previewStart(song: SongEntry): number {
  const vocals = Math.max(0, song.gap - PREVIEW_LEAD_IN);
  const at = Math.max(song.start, vocals);
  // A chart whose gap is past the end of the file: better the top than a
  // preview that is over before it starts.
  return at < song.duration - 5 ? at : 0;
}

function showPreviewBar(song: SongEntry, hint?: string): void {
  const bar = element('preview-bar');
  bar.hidden = false;
  bar.classList.remove('hushed');
  element('preview-song').textContent = `${song.artist} — ${song.title}`;
  showVocalsButton('preview-vocals', song, vocalsFor(song));
  showRangeButton(song);
  const sing = lastPick === 'click' ? 'Click it again to sing' : 'Enter to sing';
  element('preview-hint').textContent = hint
    ?? (isTouch ? 'Tap it again to sing' : `${sing} · Backspace to stop it`);
}

/**
 * Play the preselected song behind the list: the track, and its video when it
 * has one, on their own elements so nothing here can disturb a song that is
 * being sung. Abandons itself if the selection has moved on by the time the
 * media is ready.
 */
async function startPreview(song: SongEntry, from?: number): Promise<void> {
  const token = ++previewToken;
  previewing = song;
  previewTimer = null;
  closePreviewMix();
  if (previewFade !== null) clearInterval(previewFade);
  previewFade = null;

  const audio = element<HTMLAudioElement>('preview-audio');
  const video = element<HTMLVideoElement>('preview-video');
  const image = element<HTMLImageElement>('preview-image');

  const useVideo = settings.showVideo && song.video !== null;
  video.classList.toggle('showing', useVideo);
  image.classList.toggle('showing', !useVideo);
  if (useVideo && song.video) {
    // Not again for a preview restarted on the same song: that would blank
    // the video and download it a second time.
    const url = songUrl(song, song.video);
    if (video.getAttribute('src') !== url) video.src = url;
  } else {
    const art = song.background ?? song.cover;
    if (art) image.src = songUrl(song, art);
    else image.removeAttribute('src');
  }
  element('preview-stage').classList.add('on');
  showPreviewBar(song);

  const level = vocalsFor(song);
  if (isPartial(level) && song.instrumental) {
    await startPreviewMix(song, token, from ?? previewStart(song), useVideo, level);
    return;
  }

  audio.volume = 0;
  audio.src = songUrl(song, trackFor(song, level));
  try {
    await mediaReady(audio, 15_000);
  } catch {
    // A missing or slow file is not worth a notice on the way past: the song
    // itself will say so properly if anyone picks it.
    if (token === previewToken) stopPreview();
    return;
  }
  if (token !== previewToken) return;

  const at = from ?? previewStart(song);
  audio.currentTime = at;
  if (useVideo) video.currentTime = Math.max(0, at + song.videoGap);
  try {
    await audio.play();
  } catch {
    // Autoplay refused — no keystroke has reached this page yet. The cover or
    // the video still stands in, and the song plays the moment it is chosen.
    if (token === previewToken) {
      showPreviewBar(song, 'the browser blocked the sound — click the page once');
    }
    return;
  }
  if (token !== previewToken) return;
  void video.play().catch(() => {});
  fadeIn(audio, token);
}

/**
 * The preview at 30% vocals, through the mixer: both versions
 * loaded whole and played in lockstep, so the preview is still exactly what
 * will be sung. Only ever started by asking for 30% on this song.
 */
async function startPreviewMix(
  song: SongEntry, token: number, at: number, useVideo: boolean, level: number,
): Promise<void> {
  if (!song.instrumental) return;
  const audio = element<HTMLAudioElement>('preview-audio');
  const video = element<HTMLVideoElement>('preview-video');
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  showPreviewBar(song, 'loading both versions…');

  let loaded: MixPlayer;
  try {
    loaded = await MixPlayer.load(songUrl(song, song.audio), songUrl(song, song.instrumental));
  } catch {
    if (token === previewToken) showPreviewBar(song, 'the quieter-vocals mix would not load');
    return;
  }
  if (token !== previewToken) {
    loaded.close();
    return;
  }
  previewMix = loaded;
  loaded.volume = 0;
  loaded.setVocals(level, true);
  loaded.currentTime = at;
  if (useVideo) video.currentTime = Math.max(0, at + song.videoGap);
  try {
    await loaded.play();
  } catch {
    if (token === previewToken) showPreviewBar(song, 'the browser blocked the sound — click the page once');
    return;
  }
  if (token !== previewToken) return;
  showPreviewBar(song);
  void video.play().catch(() => {});
  fadeIn(loaded, token);
  previewMixSync = setInterval(() => {
    if (!useVideo || video.paused) return;
    const want = loaded.currentTime + song.videoGap;
    if (want > 0 && Math.abs(video.currentTime - want) > PREVIEW_SYNC_SLACK) video.currentTime = want;
  }, 250);
}

/** Ease the track in, so arrowing along a row is not a series of thumps. */
function fadeIn(audio: { volume: number }, token: number): void {
  const step = 50;
  let elapsed = 0;
  previewFade = setInterval(() => {
    if (token !== previewToken) return;
    elapsed += step;
    const ceiling = PREVIEW_VOLUME * settings.volume;
    audio.volume = Math.min(ceiling, (elapsed / PREVIEW_FADE_MS) * ceiling);
    if (elapsed >= PREVIEW_FADE_MS && previewFade !== null) {
      clearInterval(previewFade);
      previewFade = null;
    }
  }, step);
}

function stopPreview(): void {
  previewToken += 1;
  previewing = null;
  closePreviewMix();
  if (previewTimer !== null) clearTimeout(previewTimer);
  previewTimer = null;
  if (previewFade !== null) clearInterval(previewFade);
  previewFade = null;

  element('preview-stage').classList.remove('on');
  element('preview-bar').hidden = true;
  element('preview-bar').classList.remove('hushed');
  // Clearing src does not abort the resource already selected: load() does.
  // Otherwise the video of a song nobody chose keeps downloading all evening.
  for (const id of ['preview-audio', 'preview-video']) {
    const media = element<HTMLMediaElement>(id);
    media.pause();
    media.removeAttribute('src');
    media.load();
  }
}

/**
 * Keep the preview's video with its audio. The game does this every frame; a
 * backdrop behind a song list can be nudged four times a second, which is
 * enough to hide a stall and costs nothing.
 */
/**
 * Scrolling the list is looking at the list: the covers come back, and settle
 * again once the scrolling stops. `select` scrolls too, which lands here and
 * re-arms the same timer it just set — harmless, and it keeps the two ways of
 * moving through the list behaving identically.
 */
function bindScrollWake(): void {
  element('browse').addEventListener('scroll', () => {
    if (selectedId !== null) restSoon();
  }, { passive: true });
}

function bindPreviewSync(): void {
  const audio = element<HTMLAudioElement>('preview-audio');
  const video = element<HTMLVideoElement>('preview-video');
  audio.addEventListener('timeupdate', () => {
    if (!previewing || !video.classList.contains('showing') || video.paused) return;
    const want = audio.currentTime + previewing.videoGap;
    if (want > 0 && Math.abs(video.currentTime - want) > PREVIEW_SYNC_SLACK) {
      video.currentTime = want;
    }
  });
}

/**
 * The arrow keys on the song list. Returns true when the key has been dealt
 * with here, so the singing shortcuts below never see it.
 */
function browseKey(event: KeyboardEvent): boolean {
  lastPick = 'key';
  // Cmd+Left is "back", Ctrl+Home is the top of the page: a chord belongs to
  // the browser, not to the selection.
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  const at = selectedIndex();
  const jump = (index: number): boolean => {
    if (shown.length === 0) return true;
    select(Math.min(Math.max(index, 0), shown.length - 1));
    return true;
  };
  // From nowhere, any arrow lands on the first song rather than guessing.
  const nudge = (step: number): boolean => jump(at < 0 ? 0 : at + step);

  // Backspace while a preview plays (or is about to) only stops it: the song
  // stays preselected, so the arrows carry on from it and the next one
  // previews as usual. Once it is quiet, Backspace goes to the search box,
  // below. Works in full screen, which keeps Esc for itself.
  if (event.key === 'Backspace' && selectedId !== null
    && (previewing !== null || previewTimer !== null)
    && (!isTyping(event.target) || event.target === element('search'))) {
    event.preventDefault();
    const song = shown[at];
    stopPreview();
    stopResting();
    if (song) showPreviewBar(song, isTouch ? 'Tap it again to sing' : 'stopped · Enter to sing · arrows for the next');
    element('preview-bar').classList.add('hushed');
    return true;
  }

  // In the search box only the keys that lead out of it are ours; every other
  // letter belongs to what is being typed.
  if (isTyping(event.target)) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      return jump(at < 0 ? 0 : at);
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (at < 0) return jump(0);
      startSelected();
      return true;
    }
    return false;
  }

  // Type to search, the way a TV list does. Every letter but two was dead
  // here, and the two that were not did something startling: "s" opened
  // Settings and "f" went full screen, so typing a name from the grid was
  // impossible and reaching the search box meant the mouse. Those two keep
  // their jobs behind Shift on this screen; everywhere else they are as they
  // were. Space is not a character here: on a focused card it would sing it.
  if (event.key === '/' || (event.key.length === 1 && event.key !== ' '
    && !(event.shiftKey && (event.key === 'S' || event.key === 'F' || event.key === 'M'
      || event.key === 'R')))) {
    const search = element<HTMLInputElement>('search');
    event.preventDefault();
    if (event.key !== '/') {
      search.value += event.key;
      searchTerm = search.value.trim().toLowerCase();
      renderGrid();
    }
    search.focus();
    return true;
  }
  // And Backspace takes the last letter off, so a filter can be undone from
  // the grid without reaching for the box first. The box keeps focus, so the
  // next Backspace is its own.
  if (event.key === 'Backspace') {
    const search = element<HTMLInputElement>('search');
    event.preventDefault();
    if (search.value) {
      search.value = search.value.slice(0, -1);
      searchTerm = search.value.trim().toLowerCase();
      renderGrid();
    }
    search.focus();
    return true;
  }

  switch (event.key) {
    case 'ArrowRight': event.preventDefault(); return nudge(1);
    case 'ArrowLeft': event.preventDefault(); return nudge(-1);
    case 'ArrowDown': event.preventDefault(); return order.byArtist && at >= 0 ? jump(rowStep(at, 1)) : nudge(gridColumns());
    case 'ArrowUp': event.preventDefault(); return order.byArtist && at >= 0 ? jump(rowStep(at, -1)) : nudge(-gridColumns());
    case 'Home': event.preventDefault(); return jump(0);
    case 'End': event.preventDefault(); return jump(shown.length - 1);
    case 'Enter': {
      const song = shown[at];
      // Shift+Enter puts it in the queue instead of singing it: a printable
      // key cannot be the queue key any more, now that every printable key
      // types into the search box.
      if (event.shiftKey) {
        event.preventDefault();
        if (song) enqueue(song);
        return true;
      }
      // A focused chip or card is a button, and the browser's own click on it
      // already does the right thing.
      if (event.target instanceof HTMLButtonElement) return false;
      if (at < 0) return false;
      event.preventDefault();
      startSelected();
      return true;
    }
    case ' ':
      // A card has the focus almost every time this is pressed, and Space on a
      // focused button would launch the song: here it does nothing.
      if (event.target instanceof HTMLButtonElement
        && !(event.target as HTMLElement).classList.contains('card')) return false;
      event.preventDefault();
      return true;
    case 'M':
      // Shift+M: plain m is a letter, and goes to the search box.
      if (selectedId === null) return false;
      event.preventDefault();
      void togglePreviewVocals();
      return true;
    case 'R': {
      // Shift+R: the songs that fit inside this one's range.
      const song = shown[selectedIndex()];
      if (!song) return false;
      event.preventDefault();
      voiceFromSong(song);
      return true;
    }
    case 'Escape':
      if (selectedId === null) return false;
      event.preventDefault();
      clearSelection();
      return true;
    default: return false;
  }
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
  // A folder on this computer is nobody's but this browser's to correct.
  if (isLocal()) return;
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
  const at = track().currentTime;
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

/**
 * Say what is being waited for.
 *
 * Between Enter and the first note there is a chart to fetch, a microphone to
 * open — Chrome's own permission prompt appears over the song list, with
 * nothing to explain why — and a track to load, which on household wifi is
 * several seconds. All of it used to happen on a silent, motionless song list,
 * and the natural reading is that Enter did nothing.
 */
function showPreparing(song: SongEntry, what: string): void {
  const bar = element('preview-bar');
  bar.hidden = false;
  bar.classList.add('hushed');            // the bars are not playing anything
  element('preview-song').textContent = `${song.artist} — ${song.title}`;
  element('preview-hint').textContent = what;
}

/** Songs loading: no countdown may start another one meanwhile. A count, not
 *  a flag: a song given up for a newer one finishes while the newer one is
 *  still loading. */
let songsStarting = 0;

async function startSong(song: SongEntry): Promise<void> {
  songsStarting += 1;
  autoplay();
  try {
    await loadAndStart(song);
  } finally {
    songsStarting -= 1;
    autoplay();
  }
}

async function loadAndStart(song: SongEntry): Promise<void> {
  const token = ++startToken;
  const superseded = (): boolean => token !== startToken;

  stopSong();
  stopPreview();        // before the microphone opens, or the preview is sung
  showPreparing(song, 'getting it ready…');
  // The last song's take goes now: the result screen said it would.
  take = settings.practice ? null : new Take(
    () => ({
      time: track().currentTime,
      // Not while the game is not running, nor mid-swap: the element reads 0
      // until it has been seeked, and that would be recorded over the top.
      playing: game !== null && switchingTrack === null && !track().paused,
    }),
    // Less the pitch detector's own lag, which the scorer's delay includes
    // and a recording, placed by its samples, does not have.
    (rate) => settings.micDelay / 1000 - PITCH_LAG_SAMPLES / rate,
  );
  hideNotice();
  currentSong = song;
  takeFromQueue(song);

  let chart;
  try {
    // no-cache: kept, but checked with the server every time. The library is
    // served with a week's max-age, which suits audio and video; a chart
    // edited on the server (a gap fix) would otherwise go on playing the old
    // timing in every browser that had sung it that week.
    const response = await fetch(songUrl(song, song.txt), { cache: 'no-cache' });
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

  vocals = vocalsFor(song);
  showVocalsButton('sing-vocals', song, vocals);
  // The mixer, for every song it can mix — that is what makes the three vocal
  // levels instant. A song with no instrumental plays on the element.
  // Not on a phone: the mixer decodes both tracks whole, ~150 MB of audio
  // for a four-minute song, which is how iPhone Safari gets a tab killed.
  // There the element plays one file, and the button swaps it.
  const mixing = song.instrumental !== null && !isPhone;
  const audio = element<HTMLAudioElement>('audio');
  if (!mixing) audio.src = songUrl(song, trackFor(song, vocals));
  audio.volume = settings.volume;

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
    showPreparing(song, 'asking for the microphone — say yes');
    const opened: MicAttempt[] = [];
    for (let player = 0; player < singerCount(); player += 1) {
      opened.push(await openMic(player));
      if (superseded()) {
        for (const attempt of opened) attempt.mic?.stop();
        return;
      }
    }
    micAttempts = opened;
    opened.forEach((attempt, player) => recordMic(player, attempt.mic));
    showMicState();
  }

  // Which headphones or speakers this song is on, and so its delay. After
  // the microphone, because the browser names devices only once it is allowed.
  const delayNote = await useOutputDelay();
  if (superseded()) return;

  showScreen('sing');                     // which hides the preparing line
  const loading = element('loading');
  loading.textContent = mixing ? 'loading both tracks…' : 'loading the track…';
  loading.hidden = false;

  let fellBack: string | null = null;
  if (mixing && song.instrumental) {
    try {
      const loaded = await MixPlayer.load(songUrl(song, song.audio), songUrl(song, song.instrumental));
      if (superseded()) {
        loaded.close();
        return;
      }
      mix = loaded;
      mix.volume = settings.volume;
      mix.setVocals(vocals, true);
      mix.addEventListener('play', updateMicVisibility);
      mix.addEventListener('pause', updateMicVisibility);
    } catch (error) {
      if (superseded()) return;
      // The experiment failing is no reason not to sing: the element plays
      // the nearer of the two files it can.
      fellBack = error instanceof Error ? error.message : String(error);
      if (vocals !== 0) vocals = 1;
      showVocalsButton('sing-vocals', song, vocals);
      audio.src = songUrl(song, trackFor(song, vocals));
    }
  }

  if (!mix) {
    try {
      await mediaReady(audio);
    } catch (error) {
      loading.hidden = true;
      if (superseded()) return;
      abandonSong(song, error);
      return;
    }
  }
  loading.hidden = true;
  if (superseded()) return;

  showHints();
  game = new Game({
    canvas: element<HTMLCanvasElement>('stage'),
    chart,
    audio: track(),
    video: useVideo ? video : null,
    mics: micAttempts.map((attempt) => attempt.mic),
    names: micAttempts.map((_, player) => singerName(player)),
    settings,
    onFinish: showResult,
    touch: isTouch,
    ...(song.instrumental ? { vocalsKey: vocalsKeyText } : {}),
  });
  game.start();
  void keepAwake();
  if (delayNote) game.toast(delayNote);
  if (fellBack) game.toast(`30% vocals did not load (${fellBack}) — playing the plain track`);
  else if (vocals < 1 && song.instrumental) {
    const how = !isTouch ? 'M' : mix ? 'tap or hold the Vocals button' : 'the Vocals button';
    game.toast(`${vocalsLabel(vocals).toLowerCase()} — ${how} changes it`);
  }
}

/** The Vocals slider's starting point: the setting, as this device plays it. */
function startingVocals(): number {
  const level = Math.min(1, Math.max(0, settings.vocals));
  return isPhone && isPartial(level) ? Math.round(level) : level;
}

/** The slider's readout: "off", or how loud. */
function showVocalsSetting(): void {
  element('vocals-out').textContent = settings.vocals === 0 ? 'off' : `${Math.round(settings.vocals * 100)}%`;
}

/** The Vocals slider moved while singing on the mixer: this song follows it. */
function setSongVocals(level: number): void {
  const song = currentSong;
  if (!mix || !song?.instrumental) return;
  vocals = level;
  vocalsChoice = { id: song.id, level };
  mix.setVocals(level);
  showVocalsButton('sing-vocals', song, level);
}

/** How long a press on the vocals button is a hold, not a tap. */
const HOLD_MS = 450;
/** How long the held-open slider stays up once left alone. */
const SLIDER_LINGER_MS = 4000;

/**
 * The vocals button while singing: a tap steps it, as M does; a hold, when
 * the mixer plays the song, opens a slider under it for any level, so a level
 * can be picked without pausing. The phone's single file has no in-between,
 * so there a hold is just a tap.
 */
function bindVocalsButton(): void {
  const button = element<HTMLButtonElement>('sing-vocals');
  const pop = element('vocals-pop');
  const input = element<HTMLInputElement>('vocals-pop-input');
  const out = element('vocals-pop-out');
  let holdTimer = 0;
  let lingerTimer = 0;
  let held = false;

  const show = (): void => { out.textContent = vocals === 0 ? 'off' : `${Math.round(vocals * 100)}%`; };
  const close = (): void => {
    pop.hidden = true;
    window.clearTimeout(lingerTimer);
  };
  const linger = (): void => {
    window.clearTimeout(lingerTimer);
    lingerTimer = window.setTimeout(close, SLIDER_LINGER_MS);
  };
  const open = (): void => {
    const at = button.getBoundingClientRect();
    const host = element('sing').getBoundingClientRect();
    pop.style.left = `${Math.max(8, at.left - host.left)}px`;
    pop.style.top = `${at.bottom - host.top + 8}px`;
    input.value = String(Math.round(vocals * 100));
    show();
    pop.hidden = false;
    linger();
  };

  button.addEventListener('pointerdown', () => {
    held = false;
    window.clearTimeout(holdTimer);
    if (!mix) return;
    holdTimer = window.setTimeout(() => {
      held = true;
      open();
    }, HOLD_MS);
  });
  for (const end of ['pointerup', 'pointerleave', 'pointercancel'] as const) {
    button.addEventListener(end, () => window.clearTimeout(holdTimer));
  }
  // A long press on iOS otherwise brings up the copy callout.
  button.addEventListener('contextmenu', (event) => event.preventDefault());
  button.addEventListener('click', (event) => {
    (event.currentTarget as HTMLElement).blur();   // Space must keep pausing
    if (held) {                                    // the end of a hold, not a tap
      held = false;
      return;
    }
    close();
    void toggleVocals();
  });
  input.addEventListener('input', () => {
    setSongVocals(Number(input.value) / 100);
    show();
    linger();
  });
  document.addEventListener('pointerdown', (event) => {
    const target = event.target as Node;
    if (!pop.hidden && !pop.contains(target) && !button.contains(target)) close();
  });
}

/** What M will do next, for the key map. */
function vocalsKeyText(): string {
  const next = mix ? nextLevel(vocals) : vocals === 0 ? 1 : 0;
  if (next === 1) return 'bring the vocals back';
  if (next === 0) return 'take the vocals out';
  return `vocals to ${Math.round(next * 100)}%`;
}

/** The in-between level the mixer offers. */
const QUIET_VOCALS = 0.3;

/**
 * How loud the vocals are in the song being sung: 1 the recording, 0 the
 * instrumental, and 0.3 in between. Starts
 * from the choice made on the preview bar, or else the "without the vocals"
 * setting; M and the button change it for this song only, and never touch the
 * setting — one press mid-song should not change how every song after it
 * starts.
 */
let vocals = 1;

/**
 * The No vocals button's state for one song: chosen on the preview bar so
 * the preview plays exactly what will be sung, and carried into the song when
 * it starts. Moving to another song forgets it.
 */
let vocalsChoice: { id: string; level: number } | null = null;

/**
 * The mixer playing the current song, when there is one. Null
 * means the plain <audio> element, which is the default and the fallback.
 */
let mix: MixPlayer | null = null;

/** Whatever is playing the song: the mixer, or the <audio> element. */
function track(): Playback & { volume: number } {
  return mix ?? element<HTMLAudioElement>('audio');
}

/** How far ↑ and ↓ move the vocals. */
const VOCAL_STEP = 0.05;

/** Somewhere between off and the full recording: only the mixer plays it. */
function isPartial(level: number): boolean {
  return level > 0 && level < 1;
}

/**
 * Where M goes from here: off → 30% → 100% → off. Anything the arrows left
 * in between counts as the 30% stop, so M from 10% goes to 100%. A phone
 * plays one file at a time (see startSong), so there it is on or off.
 */
function nextLevel(level: number): number {
  if (isPhone) return level === 0 ? 1 : 0;
  if (level === 0) return QUIET_VOCALS;
  return isPartial(level) ? 1 : 0;
}

/** How loud a song's vocals should be, before anyone presses M. */
function vocalsFor(song: SongEntry): number {
  if (!song.instrumental) return 1;
  const chosen = vocalsChoice?.id === song.id ? vocalsChoice.level : null;
  if (chosen !== null && !(isPhone && isPartial(chosen))) return chosen;
  return startingVocals();
}

/** Which single file plays a level on the <audio> element: the instrumental
 *  for none, the recording otherwise. The in-between level needs the mixer. */
function trackFor(song: SongEntry, level: number): string {
  return level === 0 && song.instrumental ? song.instrumental : song.audio;
}

/** What the button and the toasts call a level. */
function vocalsLabel(level: number): string {
  if (level === 0) return 'No vocals';
  return `Vocals ${Math.round(level * 100)}%`;
}

/** Show the vocals button for a song that has an instrumental, lit whenever
 *  the vocals are anything less than full. */
function showVocalsButton(id: string, song: SongEntry, level: number): void {
  const button = element<HTMLButtonElement>(id);
  button.hidden = !song.instrumental;
  button.setAttribute('aria-pressed', String(level < 1));
  // The button on the preview bar is an icon, so its state has to live in the
  // words that come up on hover as well as in the colour — and 30% needs its
  // number beside the icon, or it would look exactly like off.
  const label = button.querySelector('.label');
  if (button.classList.contains('icon')) {
    button.title = level === 1
      ? 'Hear it — and sing it — with quieter vocals, or none (Shift+M)'
      : `Singing it at ${vocalsLabel(level).toLowerCase()} — click to change (Shift+M)`;
    button.setAttribute('aria-label', vocalsLabel(level));
    if (label) label.textContent = level > 0 && level < 1 ? `${Math.round(level * 100)}%` : '';
  } else if (label) {
    label.textContent = vocalsLabel(level);
  }
}

/**
 * Swap a playing element's track for the same song's other version, at the
 * same moment. The two files are cut from one master and line up to the
 * sample, so nothing jumps. Throws if the new file will not load.
 */
async function swapTrack(media: HTMLMediaElement, url: string): Promise<void> {
  const at = media.currentTime;
  const wasPaused = media.paused;
  media.src = url;
  await mediaReady(media);
  media.currentTime = at;
  if (!wasPaused) await media.play();
}

/**
 * The vocals button on the preview bar, or Shift+M on the song list: step it
 * for the preselected song, and let the preview play what was chosen.
 */
async function togglePreviewVocals(): Promise<void> {
  const song = shown[selectedIndex()];
  if (!song?.instrumental) return;
  const before = vocalsFor(song);
  const level = nextLevel(before);
  vocalsChoice = { id: song.id, level };
  showVocalsButton('preview-vocals', song, level);

  // Still waiting for the arrows to settle: the preview picks the right
  // version up when it starts.
  if (previewing !== song || previewTimer !== null) return;
  const audio = element<HTMLAudioElement>('preview-audio');
  const from = previewMix ? previewMix.currentTime : audio.currentTime;
  // Into or out of the mixer, or still loading: start the preview over from
  // where it was, on the right player, rather than race its own start-up.
  if (isPartial(before) || isPartial(level) || audio.paused) {
    void startPreview(song, from);
    return;
  }
  const token = previewToken;
  try {
    await swapTrack(audio, songUrl(song, trackFor(song, level)));
  } catch {
    if (token === previewToken) showPreviewBar(song, 'that version would not load');
  }
}

/** The game whose track is being swapped, so a second M — or a seek key, whose
 *  target would be overwritten by the swap — waits for it to land. */
let switchingTrack: Game | null = null;

/**
 * Step the vocals of the song being sung: off, 30%, 100% — or only on and
 * off, for a song that fell back to the <audio> element.
 *
 * On the mixer it is two gains and takes effect at once. On the <audio>
 * element it is a swap of the recording for its instrumental, or back, at the
 * same moment of the song; the two files line up to the sample, so the words
 * stay where they were. The game's clock is held while the new file loads,
 * because the element reads 0 until it has been seeked — scored against, that
 * would be a jump back to the top.
 */
async function toggleVocals(): Promise<void> {
  const current = game;
  const song = currentSong;
  if (!current || !song || switchingTrack === current) return;
  if (!song.instrumental) {
    current.toast('no instrumental for this song — the vocals stay');
    return;
  }

  const setLevel = (level: number): void => {
    vocals = level;
    vocalsChoice = { id: song.id, level };      // Sing again keeps it; the next song does not
    showVocalsButton('sing-vocals', song, level);
  };
  const said = (level: number): string =>
    (level === 0 ? 'vocals off' : level === 1 ? 'vocals on' : `vocals ${Math.round(level * 100)}%`);

  if (mix) {
    setLevel(nextLevel(vocals));
    mix.setVocals(vocals);
    current.toast(said(vocals));
    return;
  }

  // The element can only play one file: off or on, whatever the setting.
  const before = vocals;
  setLevel(before === 0 ? 1 : 0);
  const audio = element<HTMLAudioElement>('audio');
  const at = audio.currentTime;
  const wasPaused = audio.paused;
  switchingTrack = current;
  current.holdClock(true);
  try {
    audio.src = songUrl(song, trackFor(song, vocals));
    await mediaReady(audio);
    if (game !== current) return;          // the song was stopped meanwhile
    audio.currentTime = at;
    if (!wasPaused) await audio.play();
    current.toast(said(vocals));
  } catch (error) {
    if (game !== current) return;
    // Put the track back as it was rather than leave the room with silence.
    setLevel(before);
    audio.src = songUrl(song, trackFor(song, vocals));
    await mediaReady(audio).catch(() => {});
    audio.currentTime = at;
    if (!wasPaused) void audio.play().catch(() => {});
    const reason = error instanceof Error ? error.message : String(error);
    current.toast(`could not switch the track — ${reason}`);
  } finally {
    if (switchingTrack === current) switchingTrack = null;
    current.holdClock(false);
  }
}

/**
 * Stop singing and show the score so far. The line in progress is left
 * unsettled, so its bonus is not awarded for a line that was not finished.
 */
function endSongEarly(): void {
  if (!game) return;
  // Esc once the words are finished is not stopping early: every line has been
  // sung and settled, and the only thing cut short is the outro. Saying
  // "stopped early" there would accuse a singer of quitting a song they
  // finished.
  const early = !game.pastLastLine();
  const results = game.results();
  game.stop();
  showResult(results, early);
}

/** Give up on a song that cannot be played, and say why. */
function abandonSong(song: SongEntry, error: unknown): void {
  stopSong();
  element('loading').hidden = true;
  showScreen('browse');
  const reason = error instanceof Error ? error.message : String(error);
  showNotice(`Could not play "${song.artist} — ${song.title}": ${reason}.`);
  // The notice lives at the top of the list, and the list is scrolled to
  // wherever the selection was, so on its own it is invisible — from where the
  // user is looking, Enter did nothing at all. The bar is where they are
  // looking.
  showPreparing(song, `could not be played — ${reason}`);
}

function stopSong(): void {
  game?.stop();
  game = null;
  letSleep();
  stopMics();
  mix?.close();
  mix = null;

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

  // Nothing of this song may be on screen while the next one loads. The game
  // stops drawing but never wipes its last frame — staff, lyrics, score, the
  // paused panel — and an <img> given a new src keeps showing the old picture
  // until the new one has arrived, which over a slow link is the whole wait.
  const stage = element<HTMLCanvasElement>('stage');
  stage.getContext('2d')?.clearRect(0, 0, stage.width, stage.height);
  element<HTMLImageElement>('backdrop-image').removeAttribute('src');
}

const number = (value: number): string => value.toLocaleString('en-US');

function showResult(results: SongResult[], stoppedEarly = false): void {
  game = null;
  letSleep();
  // Who was actually being heard, read before `stopMics` forgets. A singer in
  // practice mode, or one whose microphone never opened, scored nothing
  // because nothing reached the app — and a card reading "Tone Deaf / 0" for
  // that is the app blaming them for its own deafness.
  const heard = results.map((_, player) => micAttempts[player]?.mic != null);
  const problems = results.map((_, player) => micAttempts[player]?.problem ?? null);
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
  fillResultColumn(0, first, heard[0] !== false, problems[0] ?? null);
  if (second) fillResultColumn(1, second, heard[1] !== false, problems[1] ?? null);
  showWinner(results, heard);
  showBest(currentSong, currentSong ? recordBest(currentSong, results, heard, stoppedEarly) : null);
  showTake(currentSong, results.length);
  renderGrid();                       // the card's "best" badge may have moved

  // Whoever is next, if anybody is: the argument about whose turn it is was
  // settled when the song was queued, so the card can just say it.
  showScreen('result');
  renderNextUp();
  // The person holding the microphone is three metres from the laptop:
  // Enter has to do something.
  (queue.length > 0 ? element('next-up') : element('to-list')).focus();
}

/** The result card's way on: whoever is next, if anybody is. Redrawn when a
 *  phone adds a song while the card is up. */
function renderNextUp(): void {
  const next = queue[0];
  const nextUp = element('next-up');
  const toList = element('to-list');
  const wasHidden = nextUp.hidden;
  // Read before hiding: a hidden button loses focus to the body.
  const focused = document.activeElement;
  nextUp.hidden = next === undefined;
  // Enter moves the evening on: to whoever is next, or back to the list.
  // It used to sing the same song again, which left Esc as the way out —
  // and in full screen Esc is the browser's, so it threw the room out of
  // full screen too (Safari cannot be asked otherwise). Again is R.
  element('again').className = 'ghost';
  toList.className = next === undefined ? 'primary' : 'ghost';
  if (next) {
    nextUp.textContent = `Next: ${queuedLabel(next)}`;
  }
  element('result-keys').textContent = next
    ? 'Enter sings the next one · R sings this again · Backspace picks another song'
    : 'Enter picks another song · R sings it again';
  // A song arriving from a phone while the card is up: Enter should now sing it.
  const onCard = focused === toList || focused === nextUp || focused === document.body;
  if (next && wasHidden && onCard) nextUp.focus();
  if (!next && onCard) toList.focus();
}

/* -------------------------------- the take ------------------------------ */

/** A file name nothing will refuse: no slashes, colons or the like. */
function fileName(...parts: string[]): string {
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '');
  return `${[...parts, stamp].join(' - ').replace(/[\\/:*?"<>|]+/g, '_')}.wav`;
}

function save(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  // Long enough for the browser to have started writing it.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * The music under the take: the instrumental when there is one, else the
 * recording itself. Decoded at a lower rate on a phone, where a whole song
 * at 44.1 kHz on top of the take is how a tab gets killed — taking the
 * recording with it.
 */
async function decodeMusic(song: SongEntry): Promise<{ channels: Float32Array[]; rate: number }> {
  const rate = isPhone ? 32_000 : 44_100;
  const response = await fetch(songUrl(song, song.instrumental ?? song.audio));
  if (!response.ok) throw new Error(`the track returned ${response.status}`);
  const decoded = await new OfflineAudioContext(2, 1, rate).decodeAudioData(await response.arrayBuffer());
  const channels = Array.from({ length: Math.min(2, decoded.numberOfChannels) },
    (_, channel) => decoded.getChannelData(channel));
  return { channels, rate };
}

/** A button that shows it is busy, and says so if it fails. */
function takeButton(label: string, make: () => Promise<Blob | null>, name: () => string): HTMLButtonElement {
  const button = document.createElement('button');
  button.className = 'ghost';
  button.textContent = label;
  button.addEventListener('click', () => {
    button.disabled = true;
    button.textContent = 'Preparing…';
    // A frame first, so "Preparing…" is drawn before the work holds the page.
    setTimeout(() => {
      make()
        .then((blob) => {
          if (blob) save(blob, name());
          button.textContent = label;
        })
        .catch((error: unknown) => {
          button.textContent = `${label} — failed: ${error instanceof Error ? error.message : String(error)}`;
        })
        .finally(() => { button.disabled = false; });
    }, 30);
  });
  return button;
}

/**
 * Offer what was sung for download: each voice alone, and all of them over
 * the music. Only for singers the take actually heard.
 */
function showTake(song: SongEntry | null, singers: number): void {
  const box = element('result-take');
  const buttons = element('result-take-buttons');
  buttons.replaceChildren();
  const recorded = song && take ? take.singers.filter((player) => player < singers) : [];
  box.hidden = !song || !take || recorded.length === 0;
  if (!song || !take || recorded.length === 0) return;
  const held = take;
  const title = `${song.artist} - ${song.title}`;
  const solo = singers === 1;

  for (const player of recorded) {
    const who = solo ? 'my voice' : `${singerName(player)}'s voice`;
    buttons.append(takeButton(
      `Download ${who}`,
      async () => {
        const voice = held.voice(player);
        return voice ? voiceWav(voice.samples, voice.rate) : null;
      },
      () => fileName(title, solo ? 'voice' : `${singerName(player)} voice`),
    ));
  }
  const music = song.instrumental ? 'music' : 'the original track';
  buttons.append(takeButton(
    `Download ${recorded.length > 1 ? 'voices' : 'voice'} + ${music}`,
    async () => {
      const { channels, rate } = await decodeMusic(song);
      const voices = recorded.flatMap((player) => held.voice(player) ?? []);
      return mixWav(channels, rate, voices);
    },
    () => fileName(title, recorded.length > 1 ? 'voices + music' : 'voice + music'),
  ));
}

function fillResultColumn(
  player: number,
  result: SongResult,
  heard: boolean,
  problem: string | null,
): void {
  const suffix = player === 0 ? '' : '-2';
  const who = element(`result-who${suffix}`);
  who.textContent = singerName(player);
  // The same colour the canvas drew them in, so the columns and the staff
  // agree about who is who.
  who.style.color = playerColour(player);

  // Nobody heard this singer: no rating, no total, and no breakdown — three
  // zeroes are not a breakdown of anything. Just what happened, and what to
  // do about it.
  const note = element(`result-note${suffix}`);
  note.hidden = heard;
  element(`result-breakdown${suffix}`).hidden = !heard;
  element(`result-rating${suffix}`).textContent = heard
    ? result.rating
    : (settings.practice ? 'Practice run' : 'Not heard');
  element(`result-total${suffix}`).textContent = heard ? number(result.total) : '–';
  if (!heard) {
    note.textContent = settings.practice
      ? 'Practice mode was on, so nothing was scored.'
      : micTrouble(problem ?? 'unknown error').advice;
    return;
  }
  element(`result-notes${suffix}`).textContent = number(result.notes);
  element(`result-golden${suffix}`).textContent = number(result.golden);
  element(`result-line${suffix}`).textContent = number(result.lineBonus);
}

function showWinner(results: SongResult[], heard: boolean[]): void {
  const banner = element('result-winner');
  // "Dad wins by 4,210" against somebody whose microphone was dead is not a
  // result, so there is no winner unless everyone was actually heard.
  const contested = results.length >= 2 && heard.every((yes) => yes);
  banner.hidden = !contested;
  if (!contested) return;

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
  const working = micState.classList.contains('live');
  micState.hidden = working && !track().paused;
}

/**
 * Name the microphone each singer is on. "Live" alone hid a Chrome quirk where
 * it kept using the built-in one however the system default was set — and with
 * two singers it also hid which of them was not being heard.
 */
function micDescription(attempt: MicAttempt): string {
  if (attempt.problem !== null) return `none (${micTrouble(attempt.problem).short})`;
  return (attempt.mic ? deviceName(attempt.mic.label) : '') || 'live';
}

/** One singer: "Mic: Trust GXT234", the wording this has always used. */
function showOneMicState(micState: HTMLElement): boolean {
  const only = micAttempts[0];
  if (!only || only.problem !== null) {
    micState.textContent = micTrouble(only?.problem ?? 'unknown error').advice;
    return false;
  }
  const name = only.mic ? deviceName(only.mic.label) : '';
  micState.textContent = (name ? `Mic: ${name}` : 'Microphone live')
    + iosAudioNote(only.mic?.cancellingEcho ?? null);   // ios-audio hack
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
    recordMic(player, attempt.mic);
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
  recordMic(player, opened.mic);
  game.setMic(opened.mic, player);
  showMicState();
  showEchoState();
  showMonitorState();
}

/* --------------------------- cancelling echo ---------------------------- */

/** Samples the room is averaged over, and the gap between them: about three
 *  quarters of a second, short enough not to hold Settings up. */
const ROOM_SAMPLES = 8;
const ROOM_GAP_MS = 90;

/** How much louder than the paused room the microphone has to be during a
 *  song before the speakers are the obvious explanation. */
const LEAK_RATIO = 1.6;

/** A measurement belongs to the dialog that started it, and no later one. */
let roomToken = 0;

/**
 * Reopen every live microphone.
 *
 * Whether the echo canceller runs is settled when the stream is opened and
 * cannot be changed on a running one, so without this the checkbox did
 * nothing at all until the next song — while the device pickers immediately
 * beside it took effect at once.
 */
async function reopenMics(): Promise<void> {
  await Promise.all(micAttempts.map((_, player) => applyMicDevice(player)));
  showEchoState();
  // The average under the line was measured through the old setting, and
  // reopening threw it away. Leaving it on screen would be a verdict about a
  // microphone that no longer exists.
  void showLeak();
}

/** "off", or how much of it is coming back. */
function monitorWords(level: number): string {
  return level === 0 ? 'off' : `${Math.round(level * 100)}%`;
}

/**
 * What hearing yourself is actually going to be like here.
 *
 * The delay decides it, and the browser knows: the time already in the audio
 * graph plus the time the output device takes. Past about 30 ms a singer
 * hears their own voice as a slap and sings worse for it, and a Bluetooth
 * speaker is several times that — which is the one thing a karaoke machine's
 * analogue foldback never had to warn anybody about.
 */
function showMonitorState(): void {
  const state = element('monitor-state');
  if (settings.monitor === 0) {
    state.textContent = '';
    return;
  }
  const delay = micAttempts.find((attempt) => attempt.mic)?.mic?.monitorDelay ?? null;
  if (delay === null) {
    state.textContent = 'It starts when a song does.';
    return;
  }
  const verdict = delay <= 30 ? 'you will not hear that'
    : delay <= 60 ? 'a slight slap, but singable'
      : 'far enough behind to put you off — a wired speaker or wired headphones fix it';
  state.textContent = `Round trip ${delay} ms: ${verdict}.`;
}

/** What the browser is doing about echo on this microphone, in two words. */
function echoWord(mic: Mic): string {
  const doing = mic.cancellingEcho;
  if (doing === null) return 'no answer';
  if (doing) return settings.echoCancellation ? 'on' : 'on anyway';
  if (!settings.echoCancellation) return 'off';
  return mic.canCancelEcho === false ? 'refused — this microphone cannot' : 'refused';
}

/**
 * Say what the browser actually did with the request, rather than repeating
 * the request back. Asking for echo cancellation is not the same as getting
 * it: a device or a driver can turn it down without raising anything, and
 * the box would sit there ticked over a microphone that never cancelled a
 * thing.
 */
function showEchoState(): void {
  const state = element('aec-state');
  if (!micAttempts.some((attempt) => attempt.mic !== null)) {
    state.textContent = settings.practice
      ? 'Practice mode is on, so there is no microphone to ask.'
      : 'Chrome only says what it is doing once a song is playing.';
    return;
  }
  const words = micAttempts.map((attempt) => (attempt.mic ? echoWord(attempt.mic) : 'no microphone'));
  const same = words.every((word) => word === words[0]);
  state.textContent = same
    ? `Chrome says: ${words[0]}.`
    : `Chrome says: ${words.map((word, player) => `${singerName(player)} ${word}`).join(' · ')}.`;
}

/** The level each microphone hears right now, averaged over a moment. */
async function roomLevels(): Promise<Array<number | null>> {
  const mics = micAttempts.map((attempt) => attempt.mic);
  const sums = mics.map(() => 0);
  for (let taken = 0; taken < ROOM_SAMPLES; taken += 1) {
    await new Promise((done) => { window.setTimeout(done, ROOM_GAP_MS); });
    mics.forEach((mic, player) => { sums[player] = (sums[player] ?? 0) + (mic?.volume ?? 0); });
  }
  return mics.map((mic, player) => (mic ? (sums[player] ?? 0) / ROOM_SAMPLES : null));
}

/** What the two measurements add up to, for one singer. */
function leakVerdict(withMusic: number, room: number): string {
  const level = (value: number): string => value.toFixed(2);
  if (withMusic < settings.threshold) {
    return `nothing is getting in — ${level(withMusic)} between the lines, under the `
      + `noise gate at ${level(settings.threshold)}. This setting cannot change a score.`;
  }
  if (withMusic > room * LEAK_RATIO) {
    return `the backing track is getting in — ${level(withMusic)} between the lines `
      + `against ${level(room)} with the song paused. Worth cancelling.`;
  }
  return `that is the room, not the speakers — ${level(withMusic)} between the lines `
    + `and ${level(room)} with the song paused. A higher noise gate helps; this will not.`;
}

/**
 * Whether the microphone is really hearing the backing track, measured
 * rather than guessed.
 *
 * Two readings, and the song supplies both. The game has been averaging each
 * microphone through the stretches where the chart says nobody is singing;
 * opening Settings pauses the song, so sampling the same microphone now is
 * the same room with the music off. What is left in the difference is the
 * speakers. A device label would have guessed this from the word "USB", and
 * been wrong in every room where the speakers face the singer.
 */
async function showLeak(): Promise<void> {
  const leak = element('aec-leak');
  const token = (roomToken += 1);
  if (settings.monitor > 0) {
    // The speakers are playing this microphone on purpose. Anything measured
    // now is that, not the backing track.
    leak.textContent = 'Hearing yourself is on, so the speakers are playing '
      + 'your microphone on purpose — there is no telling the backing track '
      + 'from that. Turn it off to measure.';
    return;
  }
  const singing = micAttempts.map((attempt, player) =>
    (attempt.mic && game ? game.heardWhileQuiet(player) : null));
  if (singing.every((level) => level === null)) {
    leak.textContent = micAttempts.some((attempt) => attempt.mic) && game
      ? 'Measuring it needs a stretch of a song with no singing in it — sing a '
        + 'little, then come back.'
      : '';
    return;
  }

  leak.textContent = 'Listening to the room…';
  const room = await roomLevels();
  if (token !== roomToken) return;        // a later dialog is asking now
  const verdicts = singing.map((level, player) => {
    const quiet = room[player] ?? null;
    if (level === null || quiet === null) return null;
    return leakVerdict(level, quiet);
  });
  const only = verdicts.filter((verdict) => verdict !== null);
  leak.textContent = only.length === 1
    ? `Your microphone: ${only[0]}`
    : verdicts.map((verdict, player) => (verdict ? `${singerName(player)}: ${verdict}` : ''))
      .filter(Boolean).join(' ');
}

/**
 * ↑ and ↓ while singing: the vocals in 5% steps, through the mixer. M still
 * jumps between the three stops. The same keys on every song, deliberately:
 * a song with no instrumental has no vocals to move, and a song on the plain
 * <audio> element (a phone, or a mixer that failed) can only swap whole
 * files, so there the arrows say so rather than quietly doing something else.
 */
function nudgeVocals(step: number): void {
  const current = game;
  const song = currentSong;
  if (!current || !song) return;
  if (!song.instrumental) {
    current.toast('no instrumental for this song — Shift+↑ ↓ is the music');
    return;
  }
  if (!mix) {
    current.toast('only on or off for this song — M switches it');
    return;
  }
  const level = Math.min(1, Math.max(0, Math.round((vocals + step) / VOCAL_STEP) * VOCAL_STEP));
  vocals = level;
  vocalsChoice = { id: song.id, level };
  showVocalsButton('sing-vocals', song, level);
  mix.setVocals(level);
  current.toast(level === 0 ? 'vocals off' : `vocals ${Math.round(level * 100)}%`);
}

/**
 * Turn the music down, or up. The laptop is across the room and its own volume
 * keys are nowhere near the person holding the microphone, and these two keys
 * did nothing at all while a song was playing.
 */
function nudgeVolume(step: number): void {
  settings.volume = Math.min(1, Math.max(0, Math.round((settings.volume + step) * 10) / 10));
  track().volume = settings.volume;
  saveSettings();
  game?.toast(settings.volume === 0
    ? 'music off'
    : `music ${Math.round(settings.volume * 100)}%`);
}

/**
 * The key hints are a reminder, not furniture: they fade once the song is
 * under way, and any keypress brings them back for a few seconds. The paused
 * panel carries the full list, at a size that can be read from the sofa.
 */
let hintsTimer: ReturnType<typeof setTimeout> | null = null;

function showHints(): void {
  const hints = document.querySelector<HTMLElement>('.hints');
  if (!hints) return;
  hints.classList.remove('faded');
  if (hintsTimer !== null) clearTimeout(hintsTimer);
  hintsTimer = setTimeout(() => hints.classList.add('faded'), 6000);
}

/* ------------------------------ phones -------------------------------- */

/**
 * Keep the screen on while a song plays. Nobody touches a phone while
 * singing into it, so it dimmed and locked mid-verse. Released with the song;
 * the browser drops it whenever the page is hidden, so it is asked for again
 * on coming back.
 */
let wakeLock: { release(): Promise<void> } | null = null;

async function keepAwake(): Promise<void> {
  const nav = navigator as Navigator & {
    wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> };
  };
  if (!nav.wakeLock || wakeLock || document.hidden) return;
  try {
    wakeLock = await nav.wakeLock.request('screen');
    // Released behind our back (page hidden): forget it so it is asked again.
    const held = wakeLock;
    (held as unknown as EventTarget).addEventListener?.('release', () => {
      if (wakeLock === held) wakeLock = null;
    });
  } catch { /* refused (battery saver, no gesture): the screen may sleep */ }
}

function letSleep(): void {
  const held = wakeLock;
  wakeLock = null;
  void held?.release().catch(() => {});
}

/**
 * A phone locked, a call taken, another app opened: the song used to play on
 * with nobody singing, scoring zero. Pause it; it waits on the pause panel.
 */
function onVisibility(): void {
  if (document.hidden) {
    if (game && !game.paused) game.pause();
    return;
  }
  if (game) void keepAwake();
}

/**
 * The touch screen's keys: the pause panel's buttons, and one Skip button
 * that is "skip the intro" in a long instrumental stretch and "show my score"
 * once the words are done — the right arrow's two jobs. Polled rather than
 * evented: pause, the song's clock and the dialogs all move it, and four
 * checks a second cost nothing.
 */
function syncTouchControls(): void {
  const sing = element('sing').classList.contains('active');
  const panel = element('touch-pause');
  const skip = element<HTMLButtonElement>('skip');
  const current = sing ? game : null;
  const dialogOpen = document.querySelector('dialog[open]') !== null;
  const paused = current !== null && current.paused && !dialogOpen
    && switchingTrack !== current;
  panel.hidden = !paused;
  if (!current || !mix) element('vocals-pop').hidden = true;
  if (paused) {
    // The mixer can play any level, so a slider; the <audio> element (a
    // phone) one file or the other, so a button.
    const button = element<HTMLButtonElement>('tp-vocals');
    const slider = element('tp-vocals-level');
    button.hidden = !currentSong?.instrumental || mix !== null;
    slider.hidden = !currentSong?.instrumental || mix === null;
    button.textContent = vocals === 0 ? 'Vocals: off — turn on' : `Vocals: on — turn off`;
    const input = element<HTMLInputElement>('tp-vocals-input');
    if (document.activeElement !== input) input.value = String(Math.round(vocals * 100));
    element('tp-vocals-out').textContent = vocals === 0 ? 'off' : `${Math.round(vocals * 100)}%`;
  }
  const action = current && !current.paused && !dialogOpen ? current.skipAction() : null;
  skip.hidden = action === null;
  if (action) {
    skip.textContent = action.kind === 'score' ? 'Show my score ›'
      : `Starts in ${Math.ceil(action.until)}s · Skip ›`;
  }
}

/**
 * The phone's Back gesture used to leave the site mid-song — onto the Google
 * login, as often as not. While a song, its score or a dialog is up there is
 * one extra history entry, and Back takes it: a dialog closes; singing, the
 * song finishes (the score, as Backspace does); on the score, back to the
 * list.
 */
let holdingBack = false;
let ignoreNextPop = false;

function syncBackEntry(): void {
  // A dialog counts too: Back closes it rather than leaving.
  const away = !element('browse').classList.contains('active')
    || document.querySelector('dialog[open]') !== null;
  if (away && !holdingBack) {
    history.pushState({ sing: true }, '');
    holdingBack = true;
  } else if (!away && holdingBack) {
    // Back on the list by a button: take the entry off again, so the next
    // Back leaves the app the way it would have before.
    holdingBack = false;
    ignoreNextPop = true;
    history.back();
  }
}

function onPopState(): void {
  if (ignoreNextPop) {
    ignoreNextPop = false;
    return;
  }
  holdingBack = false;
  const dialog = document.querySelector<HTMLDialogElement>('dialog[open]');
  if (dialog) dialog.close();
  else if (element('sing').classList.contains('active')) {
    if (game) endSongEarly();
    else {
      stopSong();
      showScreen('browse');
    }
  } else if (element('result').classList.contains('active')) {
    stopSong();
    showScreen('browse');
  }
  syncBackEntry();
}

/** True when Settings paused the song, so closing it can start things again. */
let resumeAfterSettings = false;

/** Open Settings, pausing the song first — nobody wants the chorus running
 *  while they hunt for the right microphone. */
/**
 * Play the click test and listen for it, through the same path a song takes:
 * a 'playback' AudioContext like the mixer's, the singer's own microphone in
 * a `Mic`, and a `Take` placing what it hears on the test's timeline with no
 * delay of its own. Whatever the clicks come back late by is the delay a
 * song's take needs; the scorer wants the pitch detector's lag on top.
 *
 * The echo canceller is off for it: cancelling what the speakers play is its
 * whole job, and the clicks are what the speakers play.
 */
async function measureDelay(): Promise<
  { ok: true; ms: number; heardMs: number } | { ok: false; message: string }
> {
  let mic: Mic;
  try {
    mic = await new Mic().start({ deviceId: settings.deviceId, echoCancellation: false, monitor: 0 });
  } catch (error) {
    return { ok: false, message: `the microphone would not open (${error instanceof Error ? error.name : error})` };
  }
  const ctx = new AudioContext({ latencyHint: 'playback' });
  try {
    const track = clickTrack(ctx.sampleRate);
    const buffer = ctx.createBuffer(1, track.length, ctx.sampleRate);
    buffer.copyToChannel(track, 0);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    await ctx.resume();
    const origin = ctx.currentTime + 0.3;
    const recording = new Take(
      () => ({ time: ctx.currentTime - origin, playing: ctx.currentTime >= origin }),
      () => 0,
    );
    mic.record((pcm, at) => recording.push(0, pcm, at, mic.contextTime, mic.sampleRate));
    source.start(origin);
    await new Promise((done) => setTimeout(done, (TEST_LENGTH + 0.5) * 1000));
    mic.record(null);
    const voice = recording.voice(0);
    if (!voice) return { ok: false, message: 'nothing came through the microphone' };
    const result = findClicks(voice.samples, voice.rate);
    // For whoever is debugging a measurement that will not settle.
    console.debug('click test', result);
    if (!result.ok) {
      if (result.why === 'quiet') {
        return {
          ok: false,
          message: `heard ${result.heard} of 7 clicks — turn the volume up, or hold the headphone right against the microphone`,
        };
      }
      const ms = result.lags.map((lag) => Math.round(lag * 1000));
      return {
        ok: false,
        message: `the clicks came back at different times (${Math.min(...ms)}–${Math.max(...ms)} ms) — try again, somewhere quieter`,
      };
    }
    const heardMs = Math.round(result.delay * 1000);
    const pitchMs = (PITCH_LAG_SAMPLES / mic.sampleRate) * 1000;
    return { ok: true, heardMs, ms: Math.round((heardMs + pitchMs) / 5) * 5 };
  } finally {
    mic.stop();
    void ctx.close();
  }
}

/** The slider, and which device its number is for. */
function showDelay(): void {
  element<HTMLInputElement>('delay').value = String(settings.micDelay);
  element('delay-out').textContent = `${settings.micDelay} ms · ${outputDevice}`;
}

function openSettings(): void {
  stopPreview();
  if (game && !game.paused && element('sing').classList.contains('active')) {
    game.pause();
    resumeAfterSettings = true;
  }
  void fillDevices().then(async () => {
    // Between songs, the delay follows whatever is plugged in now; during
    // one it stays the song's, and the slider says which device that is.
    if (!game) await useOutputDelay();
    showDelay();
    element<HTMLDialogElement>('settings').showModal();
    showEchoState();
    showMonitorState();
    void showLeak();                  // the song is paused now: that is the room
  });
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
  const vocalsLevel = element<HTMLInputElement>('vocals-level');
  const practice = element<HTMLInputElement>('practice');
  const tuning = element<HTMLInputElement>('tuning-on');

  secondSinger.checked = settings.secondSinger;
  singerNameInput.value = settings.singerName;
  secondNameInput.value = settings.secondSingerName;
  difficulty.value = String(settings.difficulty);
  delay.max = String(MAX_DELAY);
  showDelay();
  threshold.value = String(settings.threshold);
  element('threshold-out').textContent = settings.threshold.toFixed(2);
  aec.checked = settings.echoCancellation;
  if (isPhone) {
    // Always on there (openMic), so a box to untick would only mislead.
    aec.checked = true;
    aec.disabled = true;
    const why = aec.parentElement?.querySelector('small');
    if (why) why.textContent = 'Always on for phones: the speaker is right next to the microphone.';
    // One file at a time (see startSong): on or off, nothing in between.
    vocalsLevel.step = '100';
    const vocalsWhy = vocalsLevel.parentElement?.querySelector('small');
    if (vocalsWhy) {
      vocalsWhy.textContent = 'Off for phones, so the microphone hears you rather than the '
        + 'recording. A phone plays them on or off, nothing in between.';
    }
  }
  showVideo.checked = settings.showVideo;
  vocalsLevel.value = String(Math.round(startingVocals() * 100));
  showVocalsSetting();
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
  const measure = element<HTMLButtonElement>('delay-measure');
  const measureState = element('delay-measure-state');
  measure.addEventListener('click', () => {
    measure.disabled = true;
    measureState.textContent = 'Listening for the clicks — keep quiet…';
    void (async () => {
      await refreshOutput();
      const result = await measureDelay();
      measure.disabled = false;
      if (!result.ok) {
        measureState.textContent = `Not measured: ${result.message}.`;
        return;
      }
      settings.micDelay = Math.min(MAX_DELAY, result.ms);
      delays = setDelay(delays, outputDevice, settings.micDelay);
      saveDelays();
      saveSettings();
      showDelay();
      measureState.textContent = `The clicks came back ${result.heardMs} ms late; with the pitch `
        + `detector's own lag that is ${settings.micDelay} ms, saved for ${outputDevice}.`;
    })();
  });
  delay.addEventListener('input', () => {
    settings.micDelay = Number(delay.value);
    delays = setDelay(delays, outputDevice, settings.micDelay);
    saveDelays();
    showDelay();
    saveSettings();
  });
  const monitor = element<HTMLInputElement>('monitor');
  monitor.value = String(settings.monitor);
  element('monitor-out').textContent = monitorWords(settings.monitor);
  monitor.addEventListener('input', () => {
    settings.monitor = Number(monitor.value);
    element('monitor-out').textContent = monitorWords(settings.monitor);
    // A gain, not a constraint: this lands on the song in progress without
    // reopening anything. The echo canceller next door is the other story.
    for (const attempt of micAttempts) attempt.mic?.setMonitor(settings.monitor);
    saveSettings();
    showMonitorState();
  });
  threshold.addEventListener('input', () => {
    settings.threshold = Number(threshold.value);
    element('threshold-out').textContent = settings.threshold.toFixed(2);
    for (const attempt of micAttempts) attempt.mic?.setThreshold(settings.threshold);
    saveSettings();
  });
  aec.addEventListener('change', () => {
    settings.echoCancellation = aec.checked;
    saveSettings();
    void reopenMics();                // take effect now, not next song
  });
  showVideo.addEventListener('change', () => { settings.showVideo = showVideo.checked; saveSettings(); });
  vocalsLevel.addEventListener('input', () => {
    settings.vocals = Number(vocalsLevel.value) / 100;
    saveSettings();
    showVocalsSetting();
    // Mid-song, the mixer takes it at once; the phone's single file waits
    // for the slider to be let go, since each change there is a reload.
    if (mix) setSongVocals(settings.vocals);
  });
  vocalsLevel.addEventListener('change', () => {
    if (!mix && game && (settings.vocals === 0) !== (vocals === 0)) void toggleVocals();
  });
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
  bindOrder();
  // Tapping anywhere else folds the language chips away.
  document.addEventListener('pointerdown', (event) => {
    if (languagesOpen && !element('languages').contains(event.target as Node)) {
      languagesOpen = false;
      renderLanguages();
    }
  });
  bindPreviewSync();
  bindScrollWake();
  element<HTMLInputElement>('search').addEventListener('input', (event) => {
    searchTerm = (event.target as HTMLInputElement).value.trim().toLowerCase();
    renderGrid();
  });
  // The one touch target on the sing screen used to discard the run with no
  // card and no warning, while Esc — the keyboard's way of saying the same
  // thing — showed the score. Now they agree. "Pick another song" on the
  // result card is how you leave without singing again.
  element('quit').addEventListener('click', () => {
    if (game) endSongEarly();
    else {                             // pressed while the song was loading
      stopSong();
      showScreen('browse');
    }
  });
  element('again').addEventListener('click', () => { if (currentSong) void startSong(currentSong); });
  // Tapping the picture pauses, the way a video player does — with a mouse.
  // On a touch screen a hand or a cheek brushing the phone did the same, so
  // there it is the Pause button, and the pause panel's Carry on.
  element('stage').addEventListener('click', () => {
    if (isTouch) return;
    game?.togglePause();
    showHints();
  });
  element('touch-pause-btn').addEventListener('click', () => game?.pause());
  element('to-list').addEventListener('click', () => { stopSong(); showScreen('browse'); });

  // The touch screen's keys (see syncTouchControls).
  element('tp-resume').addEventListener('click', () => game?.resume());
  element('tp-back').addEventListener('click', () => {
    if (!game || switchingTrack === game) return;
    game.rewind();
    game.resume();
  });
  element('tp-vocals').addEventListener('click', () => { void toggleVocals(); });
  // This song only, like M: the starting level is the one in Settings.
  const tpVocals = element<HTMLInputElement>('tp-vocals-input');
  tpVocals.addEventListener('input', () => {
    setSongVocals(Number(tpVocals.value) / 100);
    element('tp-vocals-out').textContent = vocals === 0 ? 'off' : `${Math.round(vocals * 100)}%`;
  });
  element('tp-settings').addEventListener('click', openSettings);
  // Android has full screen; an iPhone has none (Add to Home Screen instead).
  const fullscreen = element<HTMLButtonElement>('tp-fullscreen');
  fullscreen.hidden = !document.fullscreenEnabled;
  fullscreen.addEventListener('click', () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void document.documentElement.requestFullscreen().catch(() => {});
  });
  document.addEventListener('fullscreenchange', () => {
    fullscreen.textContent = document.fullscreenElement ? 'Leave full screen' : 'Full screen';
  });
  element('preview-sing').addEventListener('click', startSelected);
  element('show-advanced').addEventListener('click', () => {
    element('settings').classList.add('show-advanced');
  });
  element('tp-finish').addEventListener('click', () => { if (game) endSongEarly(); });
  element('skip').addEventListener('click', () => {
    if (!game || switchingTrack === game) return;
    if (!game.skipGap()) game.finishOutro();
  });
  // "Mic: none (blocked)" is where the trouble shows; on a phone it is also
  // the way to the fix.
  element('mic-state').addEventListener('click', () => { if (isTouch) openSettings(); });
  if (isTouch) setInterval(syncTouchControls, 250);
  // A paused song is a good moment to queue the next one: the QR code shows.
  setInterval(() => {
    const paused = room !== null && game !== null && game.paused
      && element('sing').classList.contains('active')
      && document.querySelector('dialog[open]') === null
      && switchingTrack !== game;
    element('pause-room').hidden = !paused;
  }, 250);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('popstate', onPopState);
  const dialogs = new MutationObserver(syncBackEntry);
  for (const dialog of document.querySelectorAll('dialog')) {
    dialogs.observe(dialog, { attributes: true, attributeFilter: ['open'] });
  }
  element('next-up').addEventListener('click', startNextUp);
  element('preview-range').addEventListener('click', () => {
    const song = shown[selectedIndex()];
    if (song) voiceFromSong(song);
  });
  const low = element<HTMLSelectElement>('range-low');
  const high = element<HTMLSelectElement>('range-high');
  low.addEventListener('change', () => {
    voiceLow = low.value ? Number(low.value) : null;
    // A bottom above the top is nobody's voice; the end just set is the one
    // that was meant.
    if (voiceLow !== null && voiceHigh !== null && voiceLow > voiceHigh) voiceHigh = null;
    renderVoice();
    renderGrid();
  });
  high.addEventListener('change', () => {
    voiceHigh = high.value ? Number(high.value) : null;
    if (voiceLow !== null && voiceHigh !== null && voiceHigh < voiceLow) voiceLow = null;
    renderVoice();
    renderGrid();
  });
  element<HTMLSelectElement>('range-slack').addEventListener('change', (event) => {
    voiceSlack = Number((event.target as HTMLSelectElement).value);
    renderGrid();
  });
  element('range-octave').addEventListener('click', () => {
    anyOctave = !anyOctave;
    renderVoice();
    renderGrid();
  });
  element('range-clear').addEventListener('click', () => {
    clearVoice();
    renderVoice();
    const song = shown[selectedIndex()];
    if (song) showRangeButton(song);
    renderGrid();
  });
  element('queue-add').addEventListener('click', () => {
    const song = shown[selectedIndex()];
    if (song) enqueue(song);
  });
  element('preview-vocals').addEventListener('click', () => {
    void togglePreviewVocals();
    // Back to the card, so the arrows and Enter carry on from where they were.
    selectedCard?.focus({ preventScroll: true });
  });
  bindVocalsButton();

  // In full screen the browser takes Esc for itself and leaves full screen,
  // so Esc on the score — "pick another song" — also threw the room out of
  // full screen. Keyboard Lock (Chrome, Edge) hands Esc to the page instead;
  // leaving full screen is then a press-and-hold of Esc, which the browser
  // says on entering. Elsewhere this does nothing and Esc behaves as before.
  document.addEventListener('fullscreenchange', () => {
    const keyboard = (navigator as Navigator & {
      keyboard?: { lock(keys?: string[]): Promise<void>; unlock(): void };
    }).keyboard;
    if (!keyboard) return;
    if (document.fullscreenElement) void keyboard.lock(['Escape']).catch(() => {});
    else keyboard.unlock();
  });

  document.addEventListener('keydown', (event) => {
    // While a dialog is open its own controls own the keyboard: arrows move
    // sliders, Esc closes the dialog, letters go into Add songs' search.
    // Acting on those here too would nudge the song about behind the dialog.
    if (document.querySelector('dialog[open]')) return;
    // On the song list the arrows move the selection, which is also where the
    // search box's own Down and Enter are handled — so this comes before the
    // typing check, and only the keys it claims are taken.
    if (element('browse').classList.contains('active') && browseKey(event)) return;
    // The search box owns every letter it is given.
    if (isTyping(event.target)) return;

    const singing = element('sing').classList.contains('active');
    const onResult = element('result').classList.contains('active');
    // Sing again, from where the singer is standing. Enter on a focused
    // button is the browser's own job, so this is for a result screen whose
    // focus has gone elsewhere.
    if (onResult && event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault();
      if (queue.length > 0) startNextUp();
      else {
        stopSong();
        showScreen('browse');
      }
      return;
    }
    if (onResult && (event.key === 'r' || event.key === 'R')) {
      event.preventDefault();
      if (currentSong) void startSong(currentSong);
      return;
    }
    // Backspace does what Esc does. Esc is the browser's in full screen
    // (Safari will not lend it), Backspace never is.
    if (event.key === 'Escape' || event.key === 'Backspace') {
      if (singing || onResult) event.preventDefault();
      if (singing && game) endSongEarly();   // show what was scored first
      else if (singing || onResult) {
        stopSong();
        showScreen('browse');
      }
      return;
    }
    // Settings mid-song, so the microphone can be changed without stopping.
    // On the song list only the Shift form arrives here: plain `s` is the
    // first letter of "Shakira" and goes to the search box.
    if (event.key === 's' || event.key === 'S') {
      event.preventDefault();
      openSettings();
      return;
    }

    // Full screen works from the song list too, as Shift+F there — plain `f`
    // belongs to "Fallin'" now.
    if (event.key === 'f' || event.key === 'F') {
      event.preventDefault();
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
      else void document.documentElement.requestFullscreen().catch(() => {});
      return;
    }

    if (!singing || !game) return;
    showHints();                     // a key was pressed: the reminder is due
    // Nothing else until a track swap has landed: a seek now would be undone
    // by the swap putting the clock back where it was.
    if (switchingTrack === game) return;

    if (event.key === 'm' || event.key === 'M') {
      event.preventDefault();
      void toggleVocals();
      return;
    }

    // The key map, which is the paused panel: it is the one place the keys are
    // big enough to read from across the room.
    if (event.key === '?' || event.key === 'h' || event.key === 'H') {
      event.preventDefault();
      game.togglePause();          // again to put it away and carry on
      return;
    }
    // ↑ ↓ are the vocals now; Shift+↑ ↓ the music as a whole.
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const up = event.key === 'ArrowUp' ? 1 : -1;
      if (event.shiftKey) nudgeVolume(0.1 * up);
      else nudgeVocals(VOCAL_STEP * up);
      return;
    }

    // Only swallow these while singing: on the result screen Space has to keep
    // activating the focused button, and the arrows have to scroll.
    if (event.key === ' ') {
      event.preventDefault();
      game.togglePause();
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      // Past the last word there is no gap left to skip, so the same key goes
      // to the score instead of doing nothing for the length of the outro.
      if (!game.skipGap()) game.finishOutro();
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

  // The hosted library for whoever is signed in to it; for everyone else, and
  // with ?local in the address, the choice: sign in, or a folder of their own.
  hosted = await loadHosted();
  if (hosted === 'ok') void offerSignOut();
  if (hosted !== 'ok' || new URLSearchParams(location.search).has('local')) {
    songs = [];
    const before = await remembered();
    if (!(before?.ready && await useFolder(await reopen()))) await chooseLibrary();
  }
  element('local-folder').addEventListener('click', () => {
    stopPreview();
    void chooseLibrary().then((changed) => {
      if (!changed) return;
      // Another folder, other songs: nothing chosen from the old one holds.
      // The room is told, and keeps what of its queue the new folder has.
      queue.length = 0;
      selectedId = null;
      room?.songsChanged();
      renderLanguages();
      renderVoice();
      renderQueue();
      renderGrid();
    });
  });
  renderLanguages();
  renderVoice();
  renderQueue();
  renderGrid();
  // Phones queue from the hosted list, or from the names of a folder's songs.
  void openRoom();
  element('autoplay-now').addEventListener('click', () => startNextUp());
  element('autoplay-wait').addEventListener('click', () => holdAutoplay());
  // Someone at the keyboard or mouse is choosing: start the countdown again.
  for (const kind of ['keydown', 'pointerdown', 'wheel'] as const) {
    document.addEventListener(kind, () => {
      if (auto.deadline !== 0) autoplay(true);
    }, { capture: true, passive: true });
  }
  // Back in view: a fresh countdown, not one that ran out unseen.
  document.addEventListener('visibilitychange', () => autoplay(true));
  // Settings or Add songs open: no countdown behind them, and a fresh one after.
  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('close', () => autoplay(true));
  }
  element('room-badge').addEventListener('click', () => {
    element<HTMLDialogElement>('room-dialog').showModal();
  });
  if (!isLocal()) void bindLibrary({
    songsChanged: async () => { await reloadSongs(); },
    opening: stopPreview,
    languages: () => songs.map((song) => song.language),
  });
}

/** Whether this site has a song library for this visitor: 'signin' when it
 *  has one behind the sign-in, 'none' when there is none here at all. */
type Hosted = 'ok' | 'signin' | 'none';
let hosted: Hosted = 'none';

/** Read songs.json into `songs`. Checked every load: it changes whenever a
 *  song is added or a gap moves. */
async function loadHosted(): Promise<Hosted> {
  let manifest: Manifest;
  try {
    const response = await fetch('songs.json', { cache: 'no-cache' });
    if (response.status === 401 || response.status === 403) return 'signin';
    if (!response.ok) return 'none';
    manifest = await response.json() as Manifest;
  } catch {
    return 'none';               // no server, or no songs.json on it
  }
  if (manifest.version !== MANIFEST_VERSION) {
    throw new Error(
      `songs.json is version ${manifest.version}, this build expects ${MANIFEST_VERSION}. Re-run: npm run songs`,
    );
  }
  songs = manifest.songs;
  return 'ok';
}

/** Show Sign out, in Settings, where there is a session to end. A library
 *  served without the sign-in (npm run dev) has none: only oauth2-proxy
 *  answers 202 here. Signing out ends this site's session, not Google's. */
async function offerSignOut(): Promise<void> {
  const response = await fetch('/oauth2/auth', { cache: 'no-store' }).catch(() => null);
  if (response?.status !== 202) return;
  const button = element<HTMLButtonElement>('sign-out');
  button.hidden = false;
  button.addEventListener('click', () => {
    location.assign(`/oauth2/sign_out?rd=${encodeURIComponent(location.pathname)}`);
  });
}

/** Make a picked folder the library. Says how it is going in the dialog, and
 *  why not when the folder has no songs. Whether it has become the library. */
async function useFolder(folder: Folder | null): Promise<boolean> {
  if (!folder) return false;
  const state = element('welcome-state');
  state.hidden = false;
  const reading = `Reading ${folder.name || 'the folder'}…`;
  state.textContent = reading;
  const found = await loadLocal(folder.files, folder.name, (count) => {
    state.textContent = `${reading} ${count} song${count === 1 ? '' : 's'}`;
  });
  if (!found.length) {
    state.textContent = `No UltraStar songs in ${folder.name ? `“${folder.name}”` : 'that folder'}: `
      + 'no folder in it has a .txt chart with its audio beside it.';
    return false;
  }
  state.hidden = true;
  songs = found;
  const button = element('local-folder');
  button.textContent = `Songs: ${folder.name}`;
  button.hidden = false;
  return true;
}

/**
 * The choice of library: sign in to the hosted one, or sing from a folder on
 * this computer. It stays up until there are songs; reopened from the header
 * with songs already showing, it can be closed again. Whether the songs
 * changed.
 */
async function chooseLibrary(): Promise<boolean> {
  const dialog = element<HTMLDialogElement>('welcome');
  const google = element<HTMLAnchorElement>('welcome-google');
  const shared = element<HTMLButtonElement>('welcome-hosted');
  const resume = element<HTMLButtonElement>('welcome-resume');
  const choose = element<HTMLButtonElement>('welcome-pick');
  const close = element<HTMLButtonElement>('welcome-close');
  const had = songs.length > 0;

  google.hidden = hosted !== 'signin';
  google.href = `/oauth2/start?rd=${encodeURIComponent(location.pathname)}`;
  shared.hidden = hosted !== 'ok';
  shared.onclick = () => location.replace(location.pathname);
  close.hidden = !had;
  element('welcome-state').hidden = true;
  element('welcome-cannot').hidden = canPick();
  choose.disabled = !canPick();
  const before = had ? null : await remembered();
  resume.hidden = before === null;
  if (before) {
    resume.replaceChildren(`Carry on with “${before.name}”`,
      Object.assign(document.createElement('small'), { textContent: 'The folder you sang from last time' }));
  }

  return new Promise((resolve) => {
    const settle = (changed: boolean): void => {
      dialog.onclose = null;
      if (dialog.open) dialog.close();
      resolve(changed);
    };
    const take = async (ask: () => Promise<Folder | null>): Promise<void> => {
      choose.disabled = resume.disabled = true;
      element('welcome-state').hidden = true;
      const taken = await useFolder(await ask());
      choose.disabled = resume.disabled = false;
      if (taken) settle(true);
    };
    choose.onclick = () => { void take(() => pick(element<HTMLInputElement>('local-input'))); };
    resume.onclick = () => {
      void take(reopen).then(() => {
        // Said no, or the folder is gone: stop offering it.
        if (dialog.open && !isLocal()) { resume.hidden = true; void forget(); }
      });
    };
    close.onclick = () => settle(false);
    // Esc closes it only when there is a song list behind it to go back to.
    // closedby is what holds it; a second Esc gets past preventDefault alone.
    if (had) dialog.removeAttribute('closedby');
    else dialog.setAttribute('closedby', 'none');
    dialog.oncancel = (event) => { if (!songs.length) event.preventDefault(); };
    dialog.onclose = () => {
      if (songs.length) { settle(false); return; }
      // Closed all the same, by an older browser or the Back button. Up again,
      // but not at once: closing took the Back entry off with history.back(),
      // which lands later, and an entry pushed before it does is the one it
      // takes — leaving the next Back to walk out of the site.
      window.setTimeout(() => { if (!songs.length && !dialog.open) dialog.showModal(); }, 200);
    };
    dialog.showModal();
  });
}

/** Fetch the song list again — a downloaded song has just been added — and
 *  redraw it, keeping the search, the filters and the queue as they are.
 *  Whether the list was read. */
async function reloadSongs(): Promise<boolean> {
  try {
    const response = await fetch('songs.json', { cache: 'no-store' });
    const manifest = await response.json() as Manifest;
    if (manifest.version !== MANIFEST_VERSION) return false;
    songs = manifest.songs;
  } catch {
    return false;
  }
  renderLanguages();
  renderVoice();
  if (room && unknown.reloading.size === 0) roomQueue(roomItems);   // which redraws the grid
  else renderGrid();
  return true;
}

void main().catch((error: unknown) => {
  const reason = error instanceof Error ? error.message : String(error);
  showNotice(`The song list could not be loaded: ${reason}`);
});

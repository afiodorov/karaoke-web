/**
 * The phone's page, opened from the TV's QR code: the song list, a search,
 * and a button that puts a song in the TV's queue. It plays nothing: the
 * audio, video and art stay behind the sign-in (or on the TV's own disk, when
 * it sings from a folder), and this page needs none of them. See scripts/roomd.py for what a guest may do.
 */
import './remote.css';
import type { RoomItem as Item } from './room';
import { languagesOf, matches } from './search';
import { Shuffle, artistCounts, artistKey, isSolo, loadOrder, mainArtist, ordered, saveOrder } from './order';

interface Song {
  id: string;
  artist: string;
  title: string;
  language: string;
  year: string;
  duration: number;
  players: number;
}

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE = new RegExp(`^[${ALPHABET}]{6}$`);
const NAME_KEY = 'sing.guest.name';
const ME_KEY = 'sing.guest.me';
const ORDER_KEY = 'sing.guest.order';
const ROOM_CLOSED = 'That room has closed. Scan the code on the TV again, or type it here.';
/** Enough rows to scroll through; past this, typing is quicker. */
const MAX_ROWS = 400;

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`missing element #${id}`);
  return found as T;
}

/** This phone, to the room: which queued songs are its own to take back. */
function me(): string {
  let id = localStorage.getItem(ME_KEY);
  if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    try { localStorage.setItem(ME_KEY, id); } catch { /* private mode: this visit only */ }
  }
  return id;
}

const code = decodeURIComponent(location.pathname.replace(/^\/r\/?/, '').split('/')[0] ?? '')
  .toUpperCase().replace(/[^A-Z0-9]/g, '');
const api = `/__room/guest/${code}`;
const myId = me();

let songs: Song[] = [];
let queue: Item[] = [];
/** Queues the event stream has brought: see send(). */
let streamed = 0;
/** Whether the TV is listening: songs queued without it wait for it. */
let tvThere = true;
let term = '';
const chosen = new Set<string>();
/** Whether the language chips are out; folded, one chip says what is chosen. */
let languagesOpen = false;
const order = loadOrder(ORDER_KEY);
const shuffle = new Shuffle();

let toastTimer = 0;
function toast(text: string): void {
  const box = element('toast');
  box.textContent = text;
  box.classList.add('on');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => box.classList.remove('on'), 2600);
}

const ordinal = (n: number): string => {
  const tail = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `${n}${tail}`;
};

const clock = (seconds: number): string =>
  `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}`;

/* ------------------------------- joining ------------------------------- */

/** The code box, with why it is showing. `keep` leaves this page's code in
 *  it, to be corrected; a room that has closed wants the new one instead. */
function showJoin(error?: string, keep = true): void {
  element('main').hidden = true;
  element('join').hidden = false;
  const message = element('join-error');
  message.hidden = !error;
  if (error) message.textContent = error;
  const input = element<HTMLInputElement>('join-code');
  input.value = keep ? code : '';
  input.focus();
}

element('join').addEventListener('submit', (event) => {
  event.preventDefault();
  const typed = element<HTMLInputElement>('join-code').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!CODE.test(typed)) {
    showJoin('A room code is six letters and numbers, as on the TV.');
    return;
  }
  location.href = `/r/${typed}`;
});

/** The room is gone: straight to the code box, for the TV's new code. */
function closed(text = ROOM_CLOSED): void {
  showJoin(text, false);
}

/* ------------------------------- the queue ------------------------------ */

function renderQueue(): void {
  const list = element('queue');
  list.textContent = '';
  element('queue-empty').hidden = queue.length > 0;
  element('upnext-count').textContent = queue.length ? String(queue.length) : '';
  for (const item of queue) {
    const row = document.createElement('li');
    if (item.mine) row.className = 'mine';
    const what = document.createElement('span');
    what.className = 'what';
    const title = document.createElement('b');
    title.textContent = item.title;
    const artist = document.createElement('span');
    artist.textContent = item.artist;
    what.append(title, artist);
    row.append(what);
    if (item.by) {
      const by = document.createElement('span');
      by.className = 'by';
      by.textContent = item.mine ? `${item.by} (you)` : item.by;
      row.append(by);
    }
    if (item.mine) {
      const drop = document.createElement('button');
      drop.className = 'drop';
      drop.textContent = '×';
      drop.setAttribute('aria-label', `Take ${item.title} out of the queue`);
      drop.addEventListener('click', () => void send({ op: 'drop', entry: item.entry }));
      row.append(drop);
    }
    list.append(row);
  }
}

interface State { queue: Item[]; tv: boolean; library?: number }

/** Which of the room's song lists this page holds: a TV singing from a folder
 *  of its own can pick another, and the count moves when it does. */
let library = 0;

function setState(state: State & { songs?: Song[] }): void {
  if (state.songs) {
    songs = state.songs;
    library = state.library ?? 0;
    renderLanguages();
  } else if ((state.library ?? 0) !== library) {
    // Other songs on the TV now: read the list again, which comes back here.
    library = state.library ?? 0;
    void refresh();
  }
  queue = state.queue;
  tvThere = state.tv;
  element('tv-off').hidden = tvThere;
  renderQueue();
  renderSongs();
}

async function send(body: Record<string, unknown>): Promise<{ already?: boolean; place?: number } | null> {
  const before = streamed;
  try {
    const response = await fetch(api, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ me: myId, ...body }),
    });
    if (response.status === 404 || response.status === 410) {
      closed();
      return null;
    }
    if (!response.ok) {
      toast('That did not work — try again.');
      return null;
    }
    const answer = await response.json() as State & { already?: boolean; place?: number };
    // What the stream brought meanwhile may be newer than the answer, and
    // the stream catches up with the answer anyway.
    if (streamed === before) setState(answer);
    return answer;
  } catch {
    toast('No connection — try again.');
    return null;
  }
}

async function add(song: Song): Promise<void> {
  const name = element<HTMLInputElement>('name').value.trim();
  saveName(name);
  const answer = await send({ op: 'add', id: song.id, name });
  if (!answer) return;
  const place = ordinal(answer.place ?? 0);
  toast(answer.already
    ? `${song.title} is already ${place} in the queue`
    : tvThere
      ? `${song.title} — ${place} in the queue`
      : `${song.title} — ${place} in the queue, once the TV is back`);
}

function saveName(name: string): void {
  try { localStorage.setItem(NAME_KEY, name); } catch { /* this visit only */ }
}

/* ------------------------------- the songs ------------------------------ */

function renderLanguages(): void {
  const counts = new Map<string, number>();
  for (const song of songs) {
    for (const name of new Set(languagesOf(song))) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const toggle = element('lang-toggle');
  const row = element('languages');
  row.textContent = '';
  toggle.hidden = counts.size < 2;
  const picked = [...chosen];
  const summary = picked.length === 0 ? 'Language'
    : picked.length === 1 ? picked[0] ?? '' : `${picked[0]} +${picked.length - 1}`;
  toggle.textContent = `${summary} ${languagesOpen ? '▴' : '▾'}`;
  toggle.classList.toggle('on', chosen.size > 0);
  row.hidden = toggle.hidden || !languagesOpen;
  if (row.hidden) return;
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const chip = (label: string, on: boolean, click: () => void): void => {
    const button = document.createElement('button');
    button.className = on ? 'chip on' : 'chip';
    button.textContent = label;
    button.addEventListener('click', () => {
      click();
      renderLanguages();
      renderSongs();
    });
    row.append(button);
  };
  // "All" is a choice made, so it folds them away again.
  chip('All', chosen.size === 0, () => {
    chosen.clear();
    languagesOpen = false;
  });
  for (const [name] of sorted) {
    chip(name, chosen.has(name), () => {
      if (chosen.has(name)) chosen.delete(name);
      else chosen.add(name);
    });
  }
}

function renderOrder(): void {
  const az = element('order-az');
  az.textContent = order.reverse ? 'Z–A' : 'A–Z';
  az.classList.toggle('on', !order.shuffle);
  element('order-shuffle').classList.toggle('on', order.shuffle);
  element('order-artist').classList.toggle('on', order.byArtist);
}

function bindOrder(): void {
  const changed = (): void => {
    saveOrder(ORDER_KEY, order);
    renderOrder();
    renderSongs();
  };
  // From Shuffle, back into order; already in order, the other way round.
  element('order-az').addEventListener('click', () => {
    if (order.shuffle) order.shuffle = false;
    else order.reverse = !order.reverse;
    changed();
  });
  // A second press deals a new mix.
  element('order-shuffle').addEventListener('click', () => {
    if (order.shuffle) shuffle.deal();
    else order.shuffle = true;
    changed();
  });
  element('order-artist').addEventListener('click', () => {
    order.byArtist = !order.byArtist;
    changed();
  });
  element('lang-toggle').addEventListener('click', () => {
    languagesOpen = !languagesOpen;
    renderLanguages();
  });
  renderOrder();
}

/** A heading in the grouped list; an artist's narrows the list to them. */
function groupHead(label: string, count: number, artist: string | null): HTMLLIElement {
  const row = document.createElement('li');
  row.className = 'group';
  const head = document.createElement(artist ? 'button' : 'span');
  head.className = 'group-head';
  const name = document.createElement('b');
  name.textContent = label;
  const many = document.createElement('small');
  many.textContent = count === 1 ? '1 song' : `${count} songs`;
  head.append(name, many);
  if (artist) {
    head.addEventListener('click', () => {
      const search = element<HTMLInputElement>('search');
      search.value = `${artist} - `;
      term = search.value.trim().toLowerCase();
      renderSongs();
      window.scrollTo({ top: element('songs').offsetTop - 120 });
    });
  }
  row.append(head);
  return row;
}

function renderSongs(): void {
  const list = element('songs');
  list.textContent = '';
  const places = new Map(queue.map((item, index) => [item.id, index + 1]));
  const found = ordered(songs.filter((song) =>
    matches(song, term)
    && (chosen.size === 0 || languagesOf(song).some((name) => chosen.has(name)))), order, shuffle);
  const counts = artistCounts(found);
  const shownSongs = found.slice(0, MAX_ROWS);
  for (const [index, song] of shownSongs.entries()) {
    const previous = shownSongs[index - 1];
    if (order.byArtist && isSolo(song, counts)) {
      if (!previous || !isSolo(previous, counts)) list.append(groupHead('One song each', found.length - index, null));
    } else if (order.byArtist && (!previous || artistKey(previous) !== artistKey(song))) {
      list.append(groupHead(mainArtist(song), counts.get(artistKey(song)) ?? 0, mainArtist(song)));
    }
    const row = document.createElement('li');
    const button = document.createElement('button');
    const place = places.get(song.id);
    button.className = place ? 'song queued' : 'song';
    const what = document.createElement('span');
    what.className = 'what';
    const title = document.createElement('b');
    title.textContent = song.title;
    const artist = document.createElement('span');
    artist.textContent = song.artist;
    const meta = document.createElement('small');
    meta.textContent = [
      song.language, song.duration ? clock(song.duration) : '', song.players > 1 ? 'duet' : '',
    ].filter(Boolean).join(' · ');
    what.append(title, artist, meta);
    const state = document.createElement('span');
    state.className = 'state';
    state.textContent = place ? `#${place}` : '+';
    button.append(what, state);
    button.addEventListener('click', () => void add(song));
    row.append(button);
    list.append(row);
  }
  const more = element('more');
  more.hidden = found.length > 0 && found.length <= MAX_ROWS;
  more.textContent = found.length === 0
    ? 'No song here matches that.'
    : `${found.length - MAX_ROWS} more — type to narrow it down.`;
}

/* --------------------------------- start -------------------------------- */

function listen(): void {
  const events = new EventSource(`${api}/events?me=${encodeURIComponent(myId)}`);
  events.onmessage = (event: MessageEvent<string>) => {
    try {
      setState(JSON.parse(event.data) as State);
      streamed += 1;
    } catch { /* the next one will do */ }
  };
  events.addEventListener('gone', () => {
    events.close();
    closed();
  });
  // A 404 on reconnecting: the server forgot the room (it restarted, and the
  // TV has a new code by now).
  events.onerror = () => {
    if (events.readyState === EventSource.CLOSED) {
      closed('Lost the room. Scan the code on the TV again, or type it here.');
    }
  };
}

async function start(): Promise<void> {
  if (!CODE.test(code)) {
    showJoin();
    return;
  }
  element('room').textContent = `room ${code}`;
  let response: Response;
  try {
    response = await fetch(`${api}?me=${encodeURIComponent(myId)}`, { cache: 'no-store' });
  } catch {
    showJoin('No connection to the room — check the Wi-Fi and try again.');
    return;
  }
  if (response.status === 404) {
    showJoin('No room with that code. Check the code on the TV.');
    return;
  }
  if (response.status === 410) {
    closed();
    return;
  }
  if (response.status === 429) {
    showJoin('Too many wrong codes — wait a few minutes.');
    return;
  }
  if (!response.ok) {
    showJoin('The room did not answer — try again.');
    return;
  }
  const room = await response.json() as State & { songs: Song[] };
  element('main').hidden = false;

  const name = element<HTMLInputElement>('name');
  name.value = localStorage.getItem(NAME_KEY) ?? '';
  name.addEventListener('change', () => saveName(name.value.trim()));
  element<HTMLInputElement>('search').addEventListener('input', (event) => {
    term = (event.target as HTMLInputElement).value.trim().toLowerCase();
    renderSongs();
  });

  bindOrder();
  setState(room);
  listen();
  // A phone put away and taken out again may have lost its stream without
  // being told (iOS does that): read the room afresh whenever it is back.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refresh();
  });
}

async function refresh(): Promise<void> {
  try {
    const response = await fetch(`${api}?me=${encodeURIComponent(myId)}`, { cache: 'no-store' });
    if (response.status === 404 || response.status === 410) closed();
    else if (response.ok) setState(await response.json() as State & { songs: Song[] });
  } catch { /* offline: the stream will catch up when it can */ }
}

void start();

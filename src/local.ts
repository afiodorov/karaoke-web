/**
 * A song library on the visitor's own disk, for whoever is not signed in to
 * the hosted one. They pick a folder of UltraStar songs; the charts are read
 * here, in the browser, into the same rows songs.json holds, and every file is
 * played straight off the disk through a blob: URL. Nothing is uploaded.
 *
 * `scanSong` is scripts/scan_songs.py's scan_folder, in TypeScript: keep the
 * two choosing the same files.
 *
 * Chromium can remember the folder (showDirectoryPicker, a handle kept in
 * IndexedDB), so coming back is one click to let it be read again. Firefox
 * and Safari pick it afresh each visit, through <input webkitdirectory>.
 */
import { parseChart } from './parser';
import type { SongEntry } from './types';

const INSTRUMENTAL_TAG = ' [INSTR]';
const AUDIO_EXTS = ['.mp3', '.m4a', '.ogg', '.opus'];
/** What a browser can be expected to play. An UltraStar library's .avi and
 *  .flv videos are left out, and the song shows its picture instead. */
const VIDEO_EXTS = ['.mp4', '.m4v', '.webm', '.mov', '.ogv'];

const extension = (name: string): string => {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot).toLowerCase();
};
const stem = (name: string): string => {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? name : name.slice(0, dot);
};
const isInstrumental = (name: string): boolean => stem(name).endsWith(INSTRUMENTAL_TAG);
/** Plain code-point order, as Python's sorted() has it. */
const sorted = (names: string[]): string[] => [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** The chart a folder's song is read from: the first .txt, by name. */
export function chartOf(names: string[]): string | null {
  return sorted(names.filter((name) => name.toLowerCase().endsWith('.txt')))[0] ?? null;
}

/**
 * One song folder's row, or the reason it is not a song.
 *
 * @param id     The folder, as a path under the library's root.
 * @param names  Every file in the folder.
 * @param txt    The chart among them, and `text` what it says.
 */
export function scanSong(id: string, names: string[], txt: string, text: string): SongEntry | string {
  const chart = parseChart(text);
  const notes = chart.lines.flatMap((line) => line.notes);
  if (!notes.length) return 'no notes';
  if (chart.bpm <= 0) return 'bad BPM';

  const lower = new Map(names.map((name) => [name.toLowerCase(), name]));
  const media = (key: string): string | null => {
    const named = chart.headers[key];
    if (!named) return null;
    return names.includes(named) ? named : lower.get(named.toLowerCase()) ?? null;
  };

  // Never the backing track: "Song [INSTR].mp3" sorts before "Song.mp3".
  const audio = media('MP3') ?? media('AUDIO')
    ?? sorted(names.filter((name) => AUDIO_EXTS.includes(extension(name)) && !isInstrumental(name)))[0];
  if (!audio) return 'no audio';

  const wanted = stem(audio) + INSTRUMENTAL_TAG;
  const instrumental = media('INSTRUMENTAL')
    ?? sorted(names).find((name) => stem(name) === wanted && AUDIO_EXTS.includes(extension(name)))
    ?? null;

  const video = media('VIDEO');
  const headers = chart.headers;
  return {
    id,
    txt,
    title: headers.TITLE ?? id.split('/').at(-1) ?? id,
    artist: headers.ARTIST ?? '',
    language: headers.LANGUAGE ?? '',
    genre: headers.GENRE ?? '',
    year: headers.YEAR ?? '',
    edition: headers.EDITION ?? '',
    audio,
    instrumental,
    video: video && VIDEO_EXTS.includes(extension(video)) ? video : null,
    cover: media('COVER'),
    background: media('BACKGROUND'),
    bpm: chart.bpm,
    gap: chart.gap,
    start: chart.start,
    end: chart.end,
    videoGap: chart.videoGap,
    duration: Math.round(Math.max(...chart.lines.map((line) => line.end)) * 100) / 100,
    noteCount: notes.length,
    goldenCount: notes.filter((note) => note.type === '*').length,
    scoreValue: chart.scoreValue,
    minTone: chart.minTone,
    maxTone: chart.maxTone,
    players: chart.players,
  };
}

/**
 * A chart's bytes as text. Charts older than UTF-8's victory are Windows-1252;
 * `recoded` says this one was, so the app can be handed it as UTF-8.
 */
export function decodeChart(bytes: ArrayBuffer): { text: string; recoded: boolean } {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), recoded: false };
  } catch {
    return { text: new TextDecoder('windows-1252').decode(bytes), recoded: true };
  }
}

/** A file somewhere under the picked folder: `dir` is its folder's path below
 *  the root, '' for the root itself. */
export interface Picked { dir: string; file: File }

/** The files of each song, by song id and then by name. */
const library = new Map<string, Map<string, File>>();
const urls = new Map<File, string>();

/** A blob: URL for one of a local song's files; null when the song is not a
 *  local one, and the hosted library is where to look. */
export function localUrl(id: string, name: string): string | null {
  const file = library.get(id)?.get(name);
  if (!file) return null;
  let url = urls.get(file);
  if (!url) {
    url = URL.createObjectURL(file);
    urls.set(file, url);
  }
  return url;
}

/** Whether the songs on screen come from this computer. */
export const isLocal = (): boolean => library.size > 0;

/**
 * Read the picked files into a song list, and keep the files to play from.
 * Every folder holding a chart is a song, however deep it sits.
 */
export async function loadLocal(
  picked: Picked[], rootName: string, progress: (songs: number, of: number) => void,
): Promise<SongEntry[]> {
  const folders = new Map<string, Map<string, File>>();
  for (const { dir, file } of picked) {
    // Dot files are macOS's "._Song.txt" shadows; dot folders are not songs.
    if (file.name.startsWith('.') || dir.split('/').some((part) => part.startsWith('.'))) continue;
    let files = folders.get(dir);
    if (!files) folders.set(dir, files = new Map());
    files.set(file.name, file);
  }

  const next = new Map<string, Map<string, File>>();
  const songs: SongEntry[] = [];
  const candidates = [...folders].filter(([, files]) => chartOf([...files.keys()]) !== null);
  let done = 0;
  for (const [dir, files] of candidates) {
    const names = [...files.keys()];
    const txt = chartOf(names) as string;
    const id = dir || rootName;
    try {
      const { text, recoded } = decodeChart(await (files.get(txt) as File).arrayBuffer());
      const entry = scanSong(id, names, txt, text);
      if (typeof entry !== 'string') {
        // The app reads a chart as UTF-8, as the hosted library serves them.
        if (recoded) files.set(txt, new File([text], txt, { type: 'text/plain;charset=utf-8' }));
        next.set(id, files);
        songs.push(entry);
      }
    } catch { /* unreadable: not a song today */ }
    done += 1;
    if (done % 25 === 0) progress(songs.length, candidates.length);
  }
  progress(songs.length, candidates.length);
  // A folder with no songs in it leaves the library already open as it was.
  if (!songs.length) return [];
  for (const url of urls.values()) URL.revokeObjectURL(url);
  urls.clear();
  library.clear();
  for (const [id, files] of next) library.set(id, files);
  return songs.sort((a, b) => a.artist.toLowerCase().localeCompare(b.artist.toLowerCase())
    || a.title.toLowerCase().localeCompare(b.title.toLowerCase()));
}

/* ------------------------------ picking it ------------------------------ */

/** The slice of the File System Access API used here; TypeScript's DOM types
 *  do not carry the picker or the permission calls. */
interface DirHandle {
  kind: 'directory';
  name: string;
  values(): AsyncIterable<DirHandle | FileHandle>;
  queryPermission(options: { mode: 'read' }): Promise<PermissionState>;
  requestPermission(options: { mode: 'read' }): Promise<PermissionState>;
}
interface FileHandle { kind: 'file'; name: string; getFile(): Promise<File> }

const picker = (): ((options: { mode: 'read' }) => Promise<DirHandle>) | undefined =>
  (window as unknown as { showDirectoryPicker?: (options: { mode: 'read' }) => Promise<DirHandle> })
    .showDirectoryPicker?.bind(window);

/** Whether this browser can hand over a folder at all. iPhones cannot. */
export const canPick = (): boolean =>
  picker() !== undefined || 'webkitdirectory' in HTMLInputElement.prototype;

/** Only what a song is made of is worth asking the disk about. */
const WORTH = new Set(['.txt', ...AUDIO_EXTS, ...VIDEO_EXTS, '.jpg', '.jpeg', '.png', '.webp', '.gif']);

async function walk(dir: DirHandle, path: string, into: Picked[]): Promise<void> {
  const below: Array<Promise<void>> = [];
  for await (const entry of dir.values()) {
    if (entry.name.startsWith('.')) continue;
    if (entry.kind === 'directory') {
      below.push(walk(entry, path ? `${path}/${entry.name}` : entry.name, into));
    } else if (WORTH.has(extension(entry.name))) {
      below.push(entry.getFile().then((file) => { into.push({ dir: path, file }); }, () => {}));
    }
  }
  await Promise.all(below);
}

export interface Folder { name: string; files: Picked[] }

const DB = 'sing.local';
const STORE = 'folder';

function store<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    try {
      const open = indexedDB.open(DB, 1);
      open.onupgradeneeded = () => { open.result.createObjectStore(STORE); };
      open.onerror = () => resolve(undefined);
      open.onsuccess = () => {
        const request = run(open.result.transaction(STORE, mode).objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(undefined);
      };
    } catch {
      resolve(undefined);           // private windows, old browsers: no memory
    }
  });
}

/** The folder picked last time, where the browser can remember one; `ready`
 *  when it may be read again without asking. */
export async function remembered(): Promise<{ name: string; ready: boolean } | null> {
  if (!picker()) return null;
  const handle = await store<DirHandle>('readonly', (s) => s.get('handle') as IDBRequest<DirHandle>);
  if (!handle) return null;
  try {
    return { name: handle.name, ready: await handle.queryPermission({ mode: 'read' }) === 'granted' };
  } catch {
    return null;
  }
}

/** Open the remembered folder again. Asks the visitor, so it needs a click
 *  behind it unless `remembered()` said it was ready. Null when they say no. */
export async function reopen(): Promise<Folder | null> {
  const handle = await store<DirHandle>('readonly', (s) => s.get('handle') as IDBRequest<DirHandle>);
  if (!handle) return null;
  try {
    if (await handle.queryPermission({ mode: 'read' }) !== 'granted'
      && await handle.requestPermission({ mode: 'read' }) !== 'granted') return null;
    const files: Picked[] = [];
    await walk(handle, '', files);
    return { name: handle.name, files };
  } catch {
    return null;                    // the folder was moved or deleted
  }
}

export function forget(): Promise<unknown> {
  return store('readwrite', (s) => s.delete('handle'));
}

/**
 * Ask for a folder. Null when the visitor closes the picker without choosing.
 * `input` is the hidden <input type="file" webkitdirectory> for the browsers
 * with no picker of their own.
 */
export async function pick(input: HTMLInputElement): Promise<Folder | null> {
  const ask = picker();
  if (ask) {
    let handle: DirHandle;
    try {
      handle = await ask({ mode: 'read' });
    } catch {
      return null;
    }
    await store('readwrite', (s) => s.put(handle, 'handle'));
    const files: Picked[] = [];
    await walk(handle, '', files);
    return { name: handle.name, files };
  }
  return new Promise((resolve) => {
    input.value = '';
    input.onchange = () => {
      const all = [...(input.files ?? [])];
      // "Songs/Artist - Title/song.mp3": the root's name, then the folder.
      const root = all[0]?.webkitRelativePath.split('/')[0] ?? '';
      // An empty folder comes back as no files at all, and so with no name.
      resolve({
        name: root,
        files: all.map((file) => ({ dir: file.webkitRelativePath.split('/').slice(1, -1).join('/'), file })),
      });
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}

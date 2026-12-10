/**
 * The TV's side of a room: the queue lives on the server (scripts/roomd.py),
 * so phones that scan the TV's QR code can add songs to it.
 *
 * The room is this tab's. Its code and the host key that proves the tab owns
 * it are kept in sessionStorage, so a reload keeps the same room — and the
 * same QR code on the screen — while a new tab, or tomorrow, gets a new one.
 *
 * Without a server (`npm run dev` with no roomd, or roomd down) nothing here
 * throws: `Room.open` resolves to null and the queue stays in the tab, as it
 * always did.
 */
import qrcode from 'qrcode-generator';

export interface RoomItem {
  entry: number;
  id: string;
  artist: string;
  title: string;
  /** The name the guest gave, or null for a song queued on the TV itself. */
  by: string | null;
  /** Added by the phone asking; always false for the TV, which owns them all. */
  mine?: boolean;
}

const KEY = 'sing.room.v1';
/** Where the tabs of one browser ask each other who has which room. */
const CHANNEL = 'sing.room';
const API = '__room/tv';

interface Saved { code: string; host: string }

/**
 * Whether another tab of this browser is showing the room with this code.
 * Duplicating a tab copies its sessionStorage, room and host key included,
 * and two TVs on one room would both count down and both sing every song.
 * A tab that finds its room taken opens one of its own.
 */
function heldElsewhere(code: string): Promise<boolean> {
  if (typeof BroadcastChannel === 'undefined') return Promise.resolve(false);
  return new Promise((resolve) => {
    const channel = new BroadcastChannel(CHANNEL);
    const answer = (held: boolean): void => {
      channel.close();
      resolve(held);
    };
    channel.onmessage = (event: MessageEvent<{ mine?: string }>) => {
      if (event.data?.mine === code) answer(true);
    };
    channel.postMessage({ ask: code });
    window.setTimeout(() => answer(false), 300);
  });
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${API}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`room: ${response.status}`);
  return await response.json() as T;
}

export class Room {
  private events: EventSource | null = null;
  private reopening = false;
  /** How many times the listener has been told the queue: see change(). */
  private told = 0;

  private constructor(
    public code: string,
    private host: string,
    private readonly listener: (queue: RoomItem[], room: Room) => void,
    /** Asked for the songs to carry over when the server lost the room. */
    private readonly carry: () => string[],
  ) {
    // Answer a duplicated tab asking whether this room is taken: it is.
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(CHANNEL);
      channel.onmessage = (event: MessageEvent<{ ask?: string }>) => {
        if (this.code && event.data?.ask === this.code) channel.postMessage({ mine: this.code });
      };
    }
  }

  /** The address the QR code sends a phone to. */
  get url(): string {
    return `${location.origin}/r/${this.code}`;
  }

  static async open(
    listener: (queue: RoomItem[], room: Room) => void,
    carry: () => string[],
  ): Promise<Room | null> {
    const room = new Room('', '', listener, carry);
    return (await room.connect()) ? room : null;
  }

  /** Open this tab's room, or a new one; then listen to it. */
  private async connect(): Promise<boolean> {
    let saved: Partial<Saved> = {};
    try {
      saved = JSON.parse(sessionStorage.getItem(KEY) ?? '{}') as Partial<Saved>;
    } catch { /* nothing saved */ }
    // Not when reopening our own room: we would only be asking ourselves.
    if (saved.code && saved.code !== this.code && await heldElsewhere(saved.code)) saved = {};
    let opened: Saved & { queue: RoomItem[] };
    try {
      opened = await post('open', { code: saved.code, host: saved.host });
    } catch {
      return false;
    }
    const resumed = opened.code === saved.code;
    this.code = opened.code;
    this.host = opened.host;
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ code: this.code, host: this.host }));
    } catch { /* a full store: the room lasts until the reload */ }

    // A new room where there was one before means the server forgot it
    // (restarted, or the room idled out): the TV's queue is still worth
    // having, so it goes into the new room before anybody sees it empty.
    let queue = opened.queue;
    if (!resumed) {
      for (const id of this.carry()) {
        try {
          queue = (await post<{ queue: RoomItem[] }>(this.code, { host: this.host, op: 'add', id })).queue;
        } catch { /* a song the server does not know: drop it */ }
      }
    }
    this.tell(queue);
    this.listen();
    return true;
  }

  private tell(queue: RoomItem[]): void {
    this.told += 1;
    this.listener(queue, this);
  }

  private listen(): void {
    this.events?.close();
    const events = new EventSource(`${API}/${this.code}/events?host=${encodeURIComponent(this.host)}`);
    this.events = events;
    events.onmessage = (event: MessageEvent<string>) => {
      try {
        this.tell((JSON.parse(event.data) as { queue: RoomItem[] }).queue);
      } catch { /* a garbled message; the next one will do */ }
    };
    // The room closed under us, or the server answered 404 to a reconnect
    // (it restarted): open again — the same room if it is still there.
    events.addEventListener('gone', () => this.reopen());
    events.onerror = () => {
      if (events.readyState === EventSource.CLOSED) this.reopen();
    };
  }

  private reopen(): void {
    if (this.reopening) return;
    this.reopening = true;
    this.events?.close();
    this.events = null;
    const attempt = (delay: number): void => {
      window.setTimeout(() => {
        // A listener that threw is a failed attempt too, not the end of trying.
        void this.connect().catch(() => false).then((ok) => {
          if (ok) this.reopening = false;
          else attempt(Math.min(delay * 2, 60_000));
        });
      }, delay);
    };
    attempt(1000);
  }

  private async change(body: Record<string, unknown>): Promise<RoomItem[]> {
    const told = this.told;
    const answer = await post<{ queue: RoomItem[] }>(this.code, { host: this.host, ...body });
    // The answer is the queue as of this change. Whatever the stream said
    // while it was on its way may be newer, and the stream is bound to catch
    // up with the answer anyway (or the room is being opened again, which
    // reads the queue afresh): so the answer counts only if nothing came in
    // meanwhile, rather than overwrite something newer.
    if (this.told === told) this.tell(answer.queue);
    return answer.queue;
  }

  add(id: string): Promise<RoomItem[]> { return this.change({ op: 'add', id }); }
  drop(entry: number): Promise<RoomItem[]> { return this.change({ op: 'drop', entry }); }
  /** Off the queue because it is being sung now. */
  take(entry: number): Promise<RoomItem[]> { return this.change({ op: 'take', entry }); }
}

/** A QR code for `text`, as an SVG that scales to whatever box it is put in. */
export function qrSvg(text: string): string {
  const code = qrcode(0, 'M');
  code.addData(text);
  code.make();
  return code.createSvgTag({ margin: 2, scalable: true });
}

#!/usr/bin/env python3
"""Rooms: the TV's queue, which phones in the room can add songs to.

The TV opens a room and shows its code as a QR code. Anyone who scans it gets
the song list (names only, never the audio, video or art) and can add songs to
the queue, with no Google account: the code is the pass, and it is good for
this room only. The TV is the only one that starts songs; a guest can take out
only the songs they added themselves.

Rooms live in memory and nowhere else. A room nobody has touched for IDLE
seconds is gone, and so is every room when this restarts: a queue from last
Saturday turning up on a Tuesday would be worse than no queue at all.

A TV singing from a folder on its own computer (src/local.ts) has a room too,
and needs no account either: it brings its own song list — the names, nothing
else — when it opens the room, and that list is what its guests pick from. Such
a room never sees the hosted library, and the hosted library's rooms never see
such a list.

Three kinds of caller, told apart by Caddy, not by this:

  /__room/tv/...     behind the Google sign-in, like the rest of the app
  /__room/own/...    open to anyone: a TV with songs of its own
  /__room/guest/...  open to anyone: a phone

Caddy sets X-Room-Guest on the open paths and strips it on the signed-in one,
so a request that has it came in without signing in, whatever its path says;
such a request can never open or run a room on the hosted library. That is the
whole of the authorization, which is why the path is not trusted on its own: a
path is easy to dress up (`/__room/guest/../tv/open`), a header Caddy overwrote
is not.

  TV     POST /__room/tv/open                {code?, host?} -> {code, host, queue}
         GET  /__room/tv/<code>/events?host=  server-sent events: {queue, tv}
         POST /__room/tv/<code>              {host, op: add|drop|take, id?, entry?}
  OWN    POST /__room/own/open               {code?, host?, songs} -> the same
         the other two as the TV's, under /__room/own/
  GUEST  GET  /__room/guest/<code>?me=        {songs, queue, tv, library}
         GET  /__room/guest/<code>/events?me= server-sent events: {queue, tv}
         POST /__room/guest/<code>           {me, op: add|drop, id?, name?, entry?}

`library` counts the times a room's own song list has been replaced (the TV
picked another folder): a phone that sees it move reads the list again.

Anyone can open a room with songs of their own, so those are held to a budget:
so many rooms, so many from one address, so many songs in one and in all, so
many openings in ten minutes. None of it can push out a room on the hosted
library or one somebody is watching.

`me` is a random id the phone makes up and keeps; it is how "yours" is known,
and it is never sent to anybody else. `tv` says whether the TV is listening
right now. A guest asking for a room that has closed gets 410, not 404: that
code was real, so it is not counted as a guess.

  MANIFEST   the served songs.json, read for the song list   ro
  PORT       default 8000
"""
import json
import os
import re
import secrets
import select
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

MANIFEST = os.environ.get('MANIFEST', '/manifest/songs.json')
PORT = int(os.environ.get('PORT', '8000'))

IDLE = int(os.environ.get('ROOM_IDLE', str(6 * 3600)))   # an evening, then some
MAX_ROOMS = 200
MAX_QUEUE = 300
MAX_BODY = 4096
# Rooms on a song list of the TV's own, which anyone may open.
MAX_OWN_ROOMS = 50
MAX_OWN_PER_ADDRESS = 5         # a house with a TV in every room, and then one
MAX_OWN_SONGS = 20000           # in one room; the app sends no more than this
MAX_OWN_TOTAL = 300000          # in all of them together
MAX_OWN_BODY = 8 * 1024 * 1024  # 20000 songs with long names, and room to spare
OPENS_ALLOWED = 30              # per address, per MISS_WINDOW
PING = 20                       # seconds between keep-alives on an event stream
CHECK = 5                       # seconds between looks at whether its client has gone

# No 0/O, 1/I/L: read off a TV across a room and typed on a phone.
ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
CODE_LENGTH = 6                 # 31^6, about 887 million
CODE = re.compile(f'^[{ALPHABET}]{{{CODE_LENGTH}}}$')

# Wrong codes, per address: a code is a pass, so guessing one is throttled.
# Generous, because a party shares one address: after a restart every phone
# still open on the old room asks for it once. At 60 per 10 minutes, finding
# a live code by guessing still takes the better part of a century.
MISSES_ALLOWED = 60
MISS_WINDOW = 600
# A room's code, once it closes, is remembered this long: asking for it is
# then "closed", not a wrong guess, and the phone can say so.
REMEMBER_CLOSED = 24 * 3600
# Open event streams per room. Far more phones than any room holds; the cap is
# there so that one client opening thousands cannot use up the server.
MAX_STREAMS = 100


class Room:
    def __init__(self):
        self.code = ''.join(secrets.choice(ALPHABET) for _ in range(CODE_LENGTH))
        self.host = secrets.token_urlsafe(24)
        self.queue = []         # {entry, id, artist, title, by, me}
        self.next_entry = 1
        self.version = 0
        self.touched = time.monotonic()
        self.watchers = 0       # open event streams; a room being watched is not idle
        self.tvs = 0            # of which the TV's: guests are told whether it is there
        self.changed = threading.Condition(lock)
        self.closed = False
        # A TV singing from its own folder: {'list', 'by_id'}, the songs it
        # brought. None for a room on the hosted library.
        self.songs = None
        self.library = 0        # times that list has been replaced
        self.address = ''       # who opened it, for the per-address budget

    def touch(self):
        self.touched = time.monotonic()

    def bump(self):
        self.version += 1
        self.touch()
        self.changed.notify_all()

    def view(self, me=None):
        """The queue as one caller may see it: whose it is, but never their id."""
        return [
            {'entry': item['entry'], 'id': item['id'], 'artist': item['artist'],
             'title': item['title'], 'by': item['by'],
             'mine': bool(me) and item['me'] == me}
            for item in self.queue
        ]

    def state(self, me=None):
        """What an event stream and a guest are sent: the queue, and whether a
        TV is listening — songs queued with no TV there wait, and a guest
        should know that rather than wonder why nothing plays."""
        return {'queue': self.view(me), 'tv': self.tvs > 0, 'library': self.library}

    def library_list(self):
        """The songs a guest of this room picks from."""
        return self.songs['list'] if self.songs is not None else songs()['list']

    def song(self, song_id):
        by_id = self.songs['by_id'] if self.songs is not None else songs()['by_id']
        return by_id.get(song_id) if isinstance(song_id, str) else None


lock = threading.Lock()
rooms = {}
closed_codes = {}               # code -> when it closed
misses = {}                     # address -> [timestamps]
opens = {}                      # address -> [timestamps] of own rooms opened


# ------------------------------- the songs -------------------------------

_songs = {'mtime': None, 'list': [], 'by_id': {}}


def songs():
    """The library as guests see it: names, never paths. Reread when it changes."""
    try:
        mtime = os.stat(MANIFEST).st_mtime
    except OSError:
        return _songs
    if mtime != _songs['mtime']:
        try:
            with open(MANIFEST, encoding='utf-8') as fh:
                rows = json.load(fh).get('songs', [])
        except (OSError, ValueError):
            return _songs
        listed = [
            {'id': row['id'], 'artist': row.get('artist', ''), 'title': row.get('title', ''),
             'language': row.get('language', ''), 'year': row.get('year', ''),
             'duration': round(row.get('duration') or 0), 'players': row.get('players', 1)}
            for row in rows if isinstance(row, dict) and row.get('id')
        ]
        _songs.update(mtime=mtime, list=listed, by_id={song['id']: song for song in listed})
    return _songs


# ------------------------------- the rooms -------------------------------

def sweep():
    """Close rooms nobody has touched for IDLE seconds and nobody is watching."""
    while True:
        time.sleep(60)
        now = time.monotonic()
        with lock:
            for room in list(rooms.values()):
                if room.watchers == 0 and now - room.touched > IDLE:
                    close(room)
            for code, when in list(closed_codes.items()):
                if now - when > REMEMBER_CLOSED:
                    del closed_codes[code]
            for address, stamps in list(misses.items()):
                kept = [t for t in stamps if now - t < MISS_WINDOW]
                if kept:
                    misses[address] = kept
                else:
                    del misses[address]
            for address, stamps in list(opens.items()):
                kept = [t for t in stamps if now - t < MISS_WINDOW]
                if kept:
                    opens[address] = kept
                else:
                    del opens[address]


def close(room):
    """Under the lock."""
    room.closed = True
    rooms.pop(room.code, None)
    closed_codes[room.code] = time.monotonic()
    room.changed.notify_all()


def is_host(room, host):
    """Whether `host` is the room's host key. Compared as bytes: compare_digest
    raises on a str that is not ASCII, and `host` is whatever was sent."""
    return isinstance(host, str) and secrets.compare_digest(room.host.encode(), host.encode())


def tv_room(code, host, own=False):
    """Under the lock. The room with this code, if `host` is its key and it is
    the kind asked for — on the hosted library, or on songs of its own (`own`);
    else None. The kinds do not mix: a host key from one is no use on the
    other's path."""
    room = rooms.get(code) if isinstance(code, str) else None
    if room is None or not is_host(room, host) or (room.songs is not None) != own:
        return None
    return room


def open_room(code, host):
    """The TV's room: the one it had, if it still exists, or a new one."""
    with lock:
        room = tv_room(code, host)
        if room is not None:
            room.touch()
            return room
        if len(rooms) >= MAX_ROOMS:
            # The oldest untouched one makes way: a TV that is still on keeps its room.
            # (Rooms on songs of their own go first, if any are idle.)
            idle = [r for r in rooms.values() if r.watchers == 0 and r.songs is not None] \
                or [r for r in rooms.values() if r.watchers == 0]
            if not idle:
                return None
            close(min(idle, key=lambda r: r.touched))
        return new_room()


def new_room():
    """Under the lock."""
    room = Room()
    while room.code in rooms:
        room = Room()
    rooms[room.code] = room
    return room


def text(value, limit):
    """A name as given: printable, trimmed, no longer than `limit`."""
    if not isinstance(value, (str, int)) or isinstance(value, bool):
        return ''
    return ''.join(ch for ch in str(value) if ch.isprintable()).strip()[:limit]


def own_songs(rows):
    """A TV's own song list as it was sent, cut down to what a guest is shown:
    {'list', 'by_id'}, or None when it is not a list of songs at all."""
    if not isinstance(rows, list) or not rows or len(rows) > MAX_OWN_SONGS:
        return None
    by_id = {}
    for row in rows:
        if not isinstance(row, dict):
            return None
        song_id = row.get('id')
        if not isinstance(song_id, str) or not song_id or len(song_id) > 400:
            return None
        duration = row.get('duration')
        if not isinstance(duration, (int, float)) or isinstance(duration, bool) \
                or not 0 <= duration < 86400:
            duration = 0
        by_id[song_id] = {
            'id': song_id, 'artist': text(row.get('artist'), 200),
            'title': text(row.get('title'), 200) or song_id[-200:],
            'language': text(row.get('language'), 40), 'year': text(row.get('year'), 12),
            'duration': round(duration), 'players': 2 if row.get('players') == 2 else 1,
        }
    return {'list': list(by_id.values()), 'by_id': by_id}


class Busy(Exception):
    """No room to be had just now; the message says why."""


def open_own(code, host, brought, address):
    """The room of a TV that brings its own songs: the one it had, with the
    list it has now, or a new one. Busy when the budget for such rooms is
    spent and nothing idle can make way."""
    now = time.monotonic()
    with lock:
        room = tv_room(code, host, own=True)
        own = [r for r in rooms.values() if r.songs is not None and r is not room]

        def make_way(crowd, why):
            idle = [r for r in crowd if r.watchers == 0]
            if not idle:
                raise Busy(why)
            oldest = min(idle, key=lambda r: r.touched)
            close(oldest)
            own.remove(oldest)

        if room is None:
            stamps = [t for t in opens.get(address, []) if now - t < MISS_WINDOW]
            if len(stamps) >= OPENS_ALLOWED:
                opens[address] = stamps
                raise Busy('too many rooms opened from here; wait a few minutes')
            stamps.append(now)
            opens[address] = stamps
            while len([r for r in own if r.address == address]) >= MAX_OWN_PER_ADDRESS:
                make_way([r for r in own if r.address == address], 'too many rooms open from here')
            while len(own) >= MAX_OWN_ROOMS:
                make_way(own, 'too many rooms open')
        size = len(brought['list'])
        while sum(len(r.songs['list']) for r in own) + size > MAX_OWN_TOTAL:
            make_way(own, 'too many rooms open')

        if room is None:
            if len(rooms) >= MAX_ROOMS:
                make_way(own, 'too many rooms open')
            room = new_room()
            room.address = address
            room.songs = brought
            return room
        room.touch()
        if room.songs['list'] != brought['list']:
            # Another folder, or the same one with songs added: the phones
            # read the list again, and what is no longer in it cannot be sung.
            room.songs = brought
            room.library += 1
            room.queue = [item for item in room.queue if item['id'] in brought['by_id']]
            room.bump()
        return room


class Throttled(Exception):
    """This address has guessed wrong too often lately."""


class Closed(Exception):
    """The code was a room's, and that room has closed."""


def guest_room(code, address):
    """The room with this code, or None, counting misses against the address;
    Throttled when it has missed too often to be told either way."""
    now = time.monotonic()
    with lock:
        stamps = [t for t in misses.get(address, []) if now - t < MISS_WINDOW]
        if len(stamps) >= MISSES_ALLOWED:
            misses[address] = stamps
            raise Throttled
        valid = isinstance(code, str) and CODE.match(code)
        room = rooms.get(code) if valid else None
        if room is None and valid and code in closed_codes:
            raise Closed
        if room is None:
            stamps.append(now)
            misses[address] = stamps
        return room


def add(room, song_id, by, me):
    """Under the lock. The queued item, and whether it was already there."""
    song = room.song(song_id)
    if song is None:
        return None, False
    for item in room.queue:
        if item['id'] == song_id:
            return item, True
    if len(room.queue) >= MAX_QUEUE:
        return None, False
    item = {'entry': room.next_entry, 'id': song_id, 'artist': song['artist'],
            'title': song['title'], 'by': by, 'me': me}
    room.next_entry += 1
    room.queue.append(item)
    room.bump()
    return item, False


def remove(room, entry, me=None):
    """Under the lock. Take an item out; a guest (me set) only one of their own."""
    for at, item in enumerate(room.queue):
        if item['entry'] == entry and (me is None or (me and item['me'] == me)):
            del room.queue[at]
            room.bump()
            return True
    return False


def clean_name(value):
    """A singer's name as given, shortened and stripped of anything unprintable."""
    if not isinstance(value, str):
        return None
    name = ''.join(ch for ch in value if ch.isprintable()).strip()[:24]
    return name or None


def clean_me(value):
    return value if isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_-]{8,64}', value) else ''


# ------------------------------- the server ------------------------------

NOT_FOUND = {'error': 'not found'}
NO_ROOM = {'error': 'no such room'}
BAD_REQUEST = {'error': 'bad request'}


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    # A client that opens a connection and then says nothing gives its thread
    # back after this long. Event streams are unaffected: they only write.
    timeout = 60

    def log_message(self, fmt, *args):     # no addresses or codes in the log
        pass

    # --- plumbing

    def guest(self):
        return self.headers.get('X-Room-Guest') is not None

    def address(self):
        return self.headers.get('X-Real-IP') or self.client_address[0]

    def reply(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def body(self, limit=MAX_BODY):
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            return None
        if length <= 0 or length > limit:
            return None
        try:
            parsed = json.loads(self.rfile.read(length))
        except (ValueError, RecursionError):
            return None
        return parsed if isinstance(parsed, dict) else None

    def route(self):
        """(kind, code, rest, query) from the path, or None if it is not ours."""
        url = urlparse(self.path)
        parts = url.path.split('/')
        # '', '__room', kind, [code], [rest]
        if len(parts) < 3 or parts[1] != '__room' or parts[2] not in ('tv', 'own', 'guest'):
            return None
        if any(part in ('.', '..') for part in parts):
            return None
        kind = parts[2]
        if kind == 'tv' and self.guest():
            return None                    # came in without signing in
        code = parts[3] if len(parts) > 3 else ''
        rest = '/'.join(parts[4:])
        return kind, code, rest, parse_qs(url.query)

    def room(self, kind, code, host):
        """The room this caller may use, or None once the error has been sent.
        The TV proves the room is its own with the host key; a guest needs only
        the code, and pays for a wrong one."""
        if kind != 'guest':
            with lock:
                room = tv_room(code, host, own=kind == 'own')
        else:
            try:
                room = guest_room(code, self.address())
            except Throttled:
                self.reply(429, {'error': 'too many wrong codes; wait a few minutes'})
                return None
            except Closed:
                self.reply(410, {'error': 'this room has closed'})
                return None
        if room is None:
            self.reply(404, NO_ROOM)
        return room

    def events(self, room, me=None, tv=False):
        """Stream the queue whenever it changes, until the room closes or the client goes."""
        with lock:
            full = room.watchers >= MAX_STREAMS
            if not full:
                room.watchers += 1
                room.tvs += tv
                if tv and room.tvs == 1:
                    room.bump()            # guests: the TV is here
        if full:
            return self.reply(429, {'error': 'too many open'})
        # Counted from here, so everything after is inside the try: a client
        # gone before the headers are out must still be counted out, or its
        # room looks watched for ever and never closes.
        seen = -1
        wrote = time.monotonic()
        try:
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Accel-Buffering', 'no')
            self.end_headers()
            self.close_connection = True
            while True:
                with lock:
                    if room.version == seen and not room.closed:
                        room.changed.wait(CHECK)
                    closed = room.closed
                    message = None
                    if not closed and room.version != seen:
                        seen = room.version
                        message = 'data: ' + json.dumps(room.state(me)) + '\n\n'
                if closed:
                    self.wfile.write(b'event: gone\ndata: {}\n\n')
                    self.wfile.flush()
                    return
                if message is None:
                    # Nothing new. Is anybody still there? A write would only
                    # find out on the one after next; the socket says now.
                    if self.hung_up():
                        return
                    if time.monotonic() - wrote < PING:
                        continue
                    message = ': ping\n\n'
                self.wfile.write(message.encode())
                self.wfile.flush()
                wrote = time.monotonic()
        except (BrokenPipeError, ConnectionResetError, OSError):
            return
        finally:
            with lock:
                room.watchers -= 1
                room.tvs -= tv
                if tv and room.tvs == 0 and not room.closed:
                    room.bump()            # guests: the TV has gone
                else:
                    room.touch()

    def hung_up(self):
        """Whether the client has closed its end: an event stream's client never
        sends anything, so the socket turning readable means it has gone."""
        try:
            readable, _, _ = select.select([self.connection], [], [], 0)
            return bool(readable) and self.connection.recv(1, socket.MSG_PEEK) == b''
        except OSError:
            return True

    # --- requests

    def do_GET(self):                      # noqa: N802
        route = self.route()
        if route is None:
            return self.reply(404, NOT_FOUND)
        kind, code, rest, query = route
        if kind != 'guest' and rest != 'events':
            return self.reply(404, NOT_FOUND)

        def first(name):
            return (query.get(name) or [''])[0]

        room = self.room(kind, code, first('host'))
        if room is None:
            return None
        if kind != 'guest':
            return self.events(room, tv=True)
        me = clean_me(first('me'))
        if rest == 'events':
            return self.events(room, me)
        if rest:
            return self.reply(404, NOT_FOUND)
        with lock:
            room.touch()
            state = room.state(me)
            listed = room.library_list()
        return self.reply(200, {'code': room.code, 'songs': listed, **state})

    def do_POST(self):                     # noqa: N802
        route = self.route()
        if route is None:
            return self.reply(404, NOT_FOUND)
        kind, code, rest, _query = route
        opening = kind != 'guest' and code == 'open' and not rest
        body = self.body(MAX_OWN_BODY if opening and kind == 'own' else MAX_BODY)
        if body is None:
            return self.reply(400, BAD_REQUEST)

        if opening:
            if kind == 'own':
                brought = own_songs(body.get('songs'))
                if brought is None:
                    return self.reply(400, BAD_REQUEST)
                try:
                    room = open_own(body.get('code'), body.get('host'), brought, self.address())
                except Busy as busy:
                    return self.reply(503, {'error': str(busy)})
            else:
                room = open_room(body.get('code'), body.get('host'))
            if room is None:
                return self.reply(503, {'error': 'too many rooms open'})
            with lock:
                answer = {'code': room.code, 'host': room.host, 'queue': room.view()}
            return self.reply(200, answer)

        if rest:
            return self.reply(404, NOT_FOUND)
        room = self.room(kind, code, body.get('host'))
        if room is None:
            return None
        me = None                          # the TV
        if kind == 'guest':
            me = clean_me(body.get('me'))
            if not me:
                return self.reply(400, BAD_REQUEST)

        status, answer = self.change(room, body, me)
        return self.reply(status, answer)

    def change(self, room, body, me):
        """Apply one queue operation, under the lock; (status, reply body)."""
        op = body.get('op')
        with lock:
            if room.closed:
                return 404, NO_ROOM
            if op == 'add':
                item, already = add(room, body.get('id'), clean_name(body.get('name')), me or '')
                if item is None:
                    return 400, {'error': 'not a song in the library'}
                return 200, {'already': already, 'place': room.queue.index(item) + 1,
                             **room.state(me)}
            # The TV drops and takes (starts) anything; a guest only drops their own.
            if op == 'drop' or (op == 'take' and me is None):
                entry = body.get('entry')
                if not isinstance(entry, int) or isinstance(entry, bool):
                    return 400, BAD_REQUEST
                removed = remove(room, entry, me)
                return 200, {'removed': removed, **room.state(me)}
        return 400, BAD_REQUEST


def main():
    threading.Thread(target=sweep, daemon=True).start()
    server = ThreadingHTTPServer(('0.0.0.0', PORT), Handler)
    server.daemon_threads = True
    server.serve_forever()


if __name__ == '__main__':
    main()

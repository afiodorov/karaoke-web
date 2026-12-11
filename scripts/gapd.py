#!/usr/bin/env python3
"""Accept gap corrections from the admin and write them into the charts.

In dev, the tuning keys POST to /__gap and Vite's middleware records the
correction in song-overrides.json. In production that endpoint does not exist,
so the POST fails silently and the fix never leaves the one browser. This is
the production half: it writes the correction into the chart itself, which is
what UltraStar on the desktop reads too, so a fix made while singing is a fix
everywhere.

Runs behind Caddy on the box's `staging` network, never published to a host
port. Caddy's forward_auth overwrites X-Auth-Request-Email with the Google email
of the session, so that header cannot be spoofed by a client.

  SONGS      the library (default /songs)                       rw on *.txt
  ALLOWLIST  oauth2-proxy's authenticated-emails-file           ro
  ADMINS     the admins' emails (default: admins.txt beside it) ro
  BACKUPS    where a chart's previous bytes are kept            rw
  MANIFEST   the served songs.json, if its overrides need       rw, optional
             clearing after a chart is fixed

The admins are the lines of admins.txt beside ALLOWLIST (or ADMINS); with no
such file, the first usable line of ALLOWLIST. That keeps the addresses out of
this repo, which is public, and out of the Caddyfile: the family's own email
addresses live only in those files on the box. They cannot be marked inside
ALLOWLIST: oauth2-proxy takes each line whole as an address.
"""
import json
import os
import re
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fix_gap import shift_bytes  # noqa: E402  the one byte-exact #GAP rewrite

SONGS = os.environ.get('SONGS', '/songs')
ALLOWLIST = os.environ.get('ALLOWLIST', '/allowlist/family-emails.txt')
ADMINS = os.environ.get('ADMINS', os.path.join(os.path.dirname(ALLOWLIST), 'admins.txt'))
BACKUPS = os.environ.get('BACKUPS', '/backups')
MANIFEST = os.environ.get('MANIFEST', '')
PORT = int(os.environ.get('PORT', '8000'))

MAX_BODY = 4096              # nothing legitimate is this big
MAX_SHIFT_MS = 60_000        # a minute; beyond that it is a different edit


def caller(headers):
    """Who sent the request, as Caddy's forward_auth passed it on: lower-cased.

    X-Auth-Request-Email first. With --provider=google, oauth2-proxy's
    X-Auth-Request-User can be the account's numeric id rather than its
    address, and the allowlist is addresses. Caddy copies both headers from
    the auth response, replacing whatever the client sent, so neither can be
    spoofed through it.
    """
    for name in ('X-Auth-Request-Email', 'X-Auth-Request-User'):
        value = (headers.get(name) or '').strip().lower()
        if value:
            return value
    return ''


def kind(who):
    """What an identity looks like, for a log line that must not hold it."""
    if not who:
        return 'nothing'
    return 'an email address' if '@' in who else ('a number' if who.isdigit() else 'a name')


def emails(path):
    """The addresses in a file, one per line, lower-cased; '#' starts a
    comment line. None if the file cannot be read."""
    try:
        with open(path, encoding='utf-8') as fh:
            return [line.strip().lower() for line in fh
                    if line.strip() and not line.strip().startswith('#')]
    except OSError:
        return None


def admins():
    """Who the admins are: every line of ADMINS, or — with no such file —
    the first line of the allowlist, as it was before there could be several.

    Not marked inside the allowlist itself: oauth2-proxy reads every line of
    that file whole as an address, so 'x@y admin' would lock x@y out.
    Read per request, not cached, so a change takes effect at once.
    """
    listed = emails(ADMINS)
    if listed is not None:
        return set(listed)
    allowed = emails(ALLOWLIST)
    return set(allowed[:1]) if allowed else set()


def chart_path(song_id):
    """The chart for a song id, or None if the id is not a song in the library.

    Rejects anything that escapes the library: a separator or a '..' in the id
    never reaches the filesystem, and the resolved path is checked to be inside
    SONGS even so.
    """
    if not song_id or '/' in song_id or '\\' in song_id or song_id.startswith('.'):
        return None
    root = os.path.realpath(SONGS)
    folder = os.path.realpath(os.path.join(root, song_id))
    if os.path.dirname(folder) != root or not os.path.isdir(folder):
        return None
    txts = sorted(f for f in os.listdir(folder) if f.lower().endswith('.txt'))
    return os.path.join(folder, txts[0]) if txts else None


def back_up(song_id, path, data):
    """Keep the previous bytes. The library has no backup; this is it.

    Never overwrites. The tuning keys POST on every keypress — [ and ] nudge by
    10 ms a press — so several corrections a second are normal, and a
    second-resolution name would have each backup clobber the one before it
    until only the last nudge survived and the pristine chart was gone. Hence
    microseconds, and O_EXCL with a counter so even a collision cannot destroy
    an earlier copy.
    """
    folder = os.path.join(BACKUPS, song_id)
    os.makedirs(folder, exist_ok=True)
    stamp = time.strftime('%Y%m%d-%H%M%S') + f'-{time.time_ns() % 1_000_000:06d}'
    base = os.path.basename(path)
    for n in range(100):
        suffix = '' if n == 0 else f'-{n}'
        dest = os.path.join(folder, f'{stamp}{suffix}-{base}')
        try:
            fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
        except FileExistsError:
            continue
        with os.fdopen(fd, 'wb') as fh:
            fh.write(data)
        return dest
    raise OSError('could not find a free backup name')


def clear_manifest_override(song_id):
    """Drop a song's gapOffset from the served manifest.

    Without this the correction applies twice: once from the chart we just
    fixed and again from the override the manifest still carries, because
    gapOffsetFor() is `localStorage ?? song.gapOffset ?? 0`.
    """
    if not MANIFEST:
        return False
    try:
        with open(MANIFEST, encoding='utf-8') as fh:
            manifest = json.load(fh)
        songs = manifest['songs'] if isinstance(manifest, dict) else manifest
        touched = False
        for song in songs:
            if song.get('id') == song_id and song.get('gapOffset'):
                song['gapOffset'] = 0
                touched = True
        if not touched:
            return False
        tmp = MANIFEST + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as fh:
            json.dump(manifest, fh, ensure_ascii=False, separators=(',', ':'))
        os.replace(tmp, MANIFEST)     # atomic: never a half-written manifest
        return True
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print(f'manifest not updated: {exc}', file=sys.stderr, flush=True)
        return False


class Handler(BaseHTTPRequestHandler):
    server_version = 'gapd'

    def reply(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):                                  # noqa: N802
        if self.path.split('?')[0] != '/__gap':
            self.reply(404, {'error': 'not found'})
            return

        # Authorization. The header is set by Caddy, which overwrites whatever
        # the client sent; absent means this was not reached through Caddy.
        who = caller(self.headers)
        admin = admins()
        if not admin:
            self.reply(503, {'error': 'no allowlist'})
            return
        if not who or who not in admin:
            self.log_message('refused gap write: the caller is %s, not the admin', kind(who))
            self.reply(403, {'error': 'not the admin'})
            return

        length = int(self.headers.get('content-length') or 0)
        if length <= 0 or length > MAX_BODY:
            self.reply(400, {'error': 'bad length'})
            return
        try:
            payload = json.loads(self.rfile.read(length))
            song_id = payload['id']
            offset = float(payload['offset'])
        except (ValueError, KeyError, TypeError):
            self.reply(400, {'error': 'bad request'})
            return
        if not isinstance(song_id, str) or offset != offset or abs(offset) > MAX_SHIFT_MS:
            self.reply(400, {'error': 'bad request'})
            return

        path = chart_path(song_id)
        if not path:
            self.reply(404, {'error': 'no such song'})
            return

        # Zero means "the chart is already right", which is nothing to write.
        if offset == 0:
            self.reply(200, {'ok': True, 'written': False})
            return

        try:
            with open(path, 'rb') as fh:
                data = fh.read()
            old, new, rebuilt = shift_bytes(data, offset)
            backup = back_up(song_id, path, data)
            tmp = path + '.tmp'
            with open(tmp, 'wb') as fh:
                fh.write(rebuilt)
            os.replace(tmp, path)            # atomic: no half-written chart
        except ValueError:
            self.reply(422, {'error': 'no #GAP line in the chart'})
            return
        except OSError as exc:
            self.log_message('gap write failed for %r: %s', song_id, exc)
            self.reply(500, {'error': 'could not write the chart'})
            return

        cleared = clear_manifest_override(song_id)
        self.log_message('GAP %s: %.0f -> %.0f (%+.0f) by %s', song_id, old, new, offset, who)
        # `written` tells the client its local offset is now baked into the
        # chart and must be forgotten, or it would be applied a second time.
        self.reply(200, {
            'ok': True, 'written': True,
            'gap': new, 'previous': old,
            'manifestCleared': cleared,
            'backup': os.path.basename(backup),
        })

    def log_message(self, fmt, *args):
        sys.stderr.write(f'{self.log_date_time_string()} {fmt % args}\n')
        sys.stderr.flush()


def main():
    for name, path in (('SONGS', SONGS), ('BACKUPS', BACKUPS)):
        if not os.path.isdir(path):
            print(f'{name} is not a directory: {path}', file=sys.stderr)
            return 1
    print(f'gapd on :{PORT}  songs={SONGS}  admins={len(admins())}',
          file=sys.stderr, flush=True)
    ThreadingHTTPServer(('0.0.0.0', PORT), Handler).serve_forever()
    return 0


if __name__ == '__main__':
    sys.exit(main())

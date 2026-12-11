#!/usr/bin/env python3
"""Download songs from USDB into the library, one at a time, from the app.

The admin searches USDB in the app and queues songs. Each job goes through:

  1. download   USDB Syncer, headless (usdb.py), in a process of its own
  2. fix        audio that is not MP3 becomes MP3; AV1, VP9 and HEVC video
                becomes H.264 — what browsers play
  3. separate   Demucs: the "[INSTR]" backing track, and the vocals stem
  4. timing     the chart against the vocals stem (timing.py). A confident
                GAP error is written into #GAP; anything less is kept as a
                suggestion the admin can apply with one press
  5. publish    into the library, and its row into the served songs.json

THE LIBRARY HAS NO BACKUP. Nothing enters it until all five steps are done:
the song is built in STATE/work, copied into the library under a hidden name
and renamed into place, so it appears whole or not at all, and a folder of
that name already there is never touched. The only edit made to a chart
already in the library is `apply-timing`, which the admin asks for, through
fix_gap.shift_bytes, after a backup — the same as gapd.

One worker, so jobs run in the order queued: Demucs uses every core, and two
at once would only make both slower.

Runs behind Caddy on the box's `staging` network, never published to a host
port, like gapd: Caddy's forward_auth overwrites X-Auth-Request-Email, and the
admins are the lines of ADMINS, next to ALLOWLIST (gapd.admins).

  SONGS          the library                                   rw
  MANIFEST       the served songs.json                         rw
  STATE          the queue (songd.db) and work folders         rw
  BACKUPS        chart backups, shared with gapd               rw
  ALLOWLIST      oauth2-proxy's emails                         ro
  ADMINS         the admins' emails (admins.txt beside it)     ro
  DEMUCS         the demucs command
  USDB_USER, USDB_PASSWORD   USDB shows nothing to strangers
"""
import json
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import threading
import time
import traceback
import unicodedata
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import make_instrumentals  # noqa: E402
import scan_songs  # noqa: E402
import timing  # noqa: E402
from fix_gap import shift_bytes  # noqa: E402
from gapd import admins, back_up, caller, kind  # noqa: E402  one idea of who the admin is

SONGS = os.environ.get('SONGS', '/songs')
MANIFEST = os.environ.get('MANIFEST', '/manifest/songs.json')
STATE = os.environ.get('STATE', '/state')
DEMUCS = os.environ.get('DEMUCS', 'demucs')
DEMUCS_JOBS = int(os.environ.get('DEMUCS_JOBS', '4'))
PORT = int(os.environ.get('PORT', '8000'))
PREFIX = '/__songd'

DOWNLOAD_TIMEOUT = 30 * 60
MAX_BODY = 4096
STEPS = ('download', 'fix', 'separate', 'timing', 'publish')
FINISHED = ('done', 'failed', 'cancelled')
LOG_LINES = 400


class Cancelled(Exception):
    pass


class JobError(Exception):
    """A failure worth showing the admin as it is, without a traceback."""


def key(name):
    """Folder names compare like this: macOS writes NFD, everything else NFC."""
    return unicodedata.normalize('NFC', name).casefold()


def library_names():
    try:
        return {key(n) for n in os.listdir(SONGS) if not n.startswith('.')}
    except OSError:
        return set()


# ---------------------------------------------------------------- the queue

class Queue:
    """Jobs in sqlite, so a restart loses nothing. One connection, one lock:
    a handful of rows and two threads need nothing cleverer."""

    def __init__(self, path):
        self.lock = threading.Lock()
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute('''CREATE TABLE IF NOT EXISTS jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            usdb_id INTEGER NOT NULL, artist TEXT, title TEXT,
            state TEXT NOT NULL, step TEXT, detail TEXT, error TEXT,
            folder TEXT, timing TEXT, log TEXT NOT NULL DEFAULT '',
            requested_by TEXT, created REAL, updated REAL)''')
        # A job that was running when the service stopped starts again.
        self.db.execute("UPDATE jobs SET state='queued', step=NULL, detail=NULL "
                        "WHERE state='running'")
        self.wake = threading.Event()
        self.cancelled = set()

    def rows(self, sql, *args):
        with self.lock:
            return [dict(r) for r in self.db.execute(sql, args)]

    def get(self, job_id):
        found = self.rows('SELECT * FROM jobs WHERE id=?', job_id)
        return found[0] if found else None

    def update(self, job_id, **fields):
        fields['updated'] = time.time()
        sets = ', '.join(f'{k}=?' for k in fields)
        with self.lock:
            self.db.execute(f'UPDATE jobs SET {sets} WHERE id=?', (*fields.values(), job_id))

    def log(self, job_id, line):
        line = line.rstrip()
        if not line:
            return
        with self.lock:
            row = self.db.execute('SELECT log FROM jobs WHERE id=?', (job_id,)).fetchone()
            lines = (row[0].splitlines() if row and row[0] else [])[-LOG_LINES:] + [line]
            self.db.execute('UPDATE jobs SET log=?, updated=? WHERE id=?',
                            ('\n'.join(lines), time.time(), job_id))

    def add(self, usdb_id, artist, title, who):
        now = time.time()
        with self.lock:
            cur = self.db.execute(
                'INSERT INTO jobs (usdb_id, artist, title, state, requested_by, created, updated) '
                "VALUES (?, ?, ?, 'queued', ?, ?, ?)", (usdb_id, artist, title, who, now, now))
            job_id = cur.lastrowid
        self.wake.set()
        return job_id

    def next(self):
        found = self.rows("SELECT * FROM jobs WHERE state='queued' ORDER BY id LIMIT 1")
        return found[0] if found else None

    def check(self, job_id):
        if job_id in self.cancelled:
            raise Cancelled


# ---------------------------------------------------------------- the steps

def run_logged(queue, job, cmd, timeout, env=None):
    """Run a command, its output into the job's log line by line, killable by
    Cancel. Returns every line it printed."""
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, errors='replace', env=env, start_new_session=True)
    began, last, lines = time.monotonic(), '', []
    killer = threading.Thread(target=_watch, args=(queue, job['id'], proc, began, timeout),
                              daemon=True)
    killer.start()
    for line in proc.stdout:
        lines.append(line.rstrip('\n'))
        queue.log(job['id'], line)
        if line.strip():
            last = line.strip()
            if line.startswith('INFO '):
                queue.update(job['id'], detail=line[5:].strip()[:140])
    proc.wait()
    queue.check(job['id'])
    if proc.returncode != 0:
        if time.monotonic() - began >= timeout:
            raise JobError(f'took longer than {timeout // 60} minutes')
        raise JobError(last[-300:] or f'exited with {proc.returncode}')
    return lines


def _watch(queue, job_id, proc, began, timeout):
    while proc.poll() is None:
        if job_id in queue.cancelled or time.monotonic() - began >= timeout:
            os.killpg(proc.pid, signal.SIGTERM)
            return
        time.sleep(0.5)


def step_download(queue, job, work):
    if not os.environ.get('USDB_USER') or not os.environ.get('USDB_PASSWORD'):
        raise JobError('the server has no USDB login (USDB_USER, USDB_PASSWORD)')
    here = os.path.dirname(os.path.abspath(__file__))
    lines = run_logged(queue, job, [sys.executable, '-s', os.path.join(here, 'usdb.py'),
                                    'download', str(job['usdb_id']), work],
                       DOWNLOAD_TIMEOUT)
    folder = next((line[7:] for line in reversed(lines) if line.startswith('FOLDER ')), '')
    if not os.path.isdir(folder) or os.path.dirname(os.path.abspath(folder)) != os.path.abspath(work):
        raise JobError(f'the download did not make a song folder ({folder[:120]})')
    return folder


def probe(path):
    out = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type,codec_name',
                          '-of', 'json', path], capture_output=True, text=True, timeout=60)
    streams = json.loads(out.stdout or '{}').get('streams', [])
    return {s.get('codec_type'): s.get('codec_name') for s in reversed(streams)}


def chart_file(folder):
    txts = sorted(f for f in os.listdir(folder) if f.lower().endswith('.txt'))
    if not txts:
        raise JobError('the download has no chart')
    return os.path.join(folder, txts[0])


def set_header(chart, name, value):
    """Rewrite one header line of a chart, byte for byte otherwise."""
    data = open(chart, 'rb').read()
    lines = data.split(b'\n')
    tag = f'#{name}:'.encode()
    for i, line in enumerate(lines):
        if line.upper().startswith(tag):
            ending = b'\r' if line.endswith(b'\r') else b''
            lines[i] = tag + value.encode('utf-8') + ending
            break
    with open(chart, 'wb') as fh:
        fh.write(b'\n'.join(lines))


def step_fix(queue, job, folder):
    """What fix_songs.py did to a whole library, to this one new folder only."""
    chart = chart_file(folder)
    headers = make_instrumentals.read_headers(chart)
    audio = make_instrumentals.song_audio(folder)
    if not audio:
        raise JobError('the download has no audio')
    path = os.path.join(folder, audio)
    codec = probe(path).get('audio')
    if codec != 'mp3' or not audio.lower().endswith('.mp3'):
        mp3 = os.path.splitext(audio)[0] + '.mp3'
        queue.update(job['id'], detail=f'audio {codec} → MP3')
        run_logged(queue, job, ['ffmpeg', '-v', 'error', '-y', '-i', path, '-vn',
                                '-c:a', 'libmp3lame', '-q:a', '2',
                                os.path.join(folder, mp3 + '.part.mp3')], 15 * 60)
        os.replace(os.path.join(folder, mp3 + '.part.mp3'), os.path.join(folder, mp3))
        if mp3 != audio:
            os.remove(path)
        for name in ('MP3', 'AUDIO'):
            if name in headers:
                set_header(chart, name, mp3)
    video = headers.get('VIDEO')
    if video and os.path.exists(os.path.join(folder, video)):
        vpath = os.path.join(folder, video)
        vcodec = probe(vpath).get('video')
        if vcodec in ('av1', 'vp9', 'hevc', 'vp8'):
            out = os.path.splitext(video)[0] + '.mp4'
            queue.update(job['id'], detail=f'video {vcodec} → H.264')
            run_logged(queue, job, ['ffmpeg', '-v', 'error', '-y', '-i', vpath, '-an',
                                    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22',
                                    '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
                                    os.path.join(folder, out + '.part.mp4')], 30 * 60)
            os.replace(os.path.join(folder, out + '.part.mp4'), os.path.join(folder, out))
            if out != video:
                os.remove(vpath)
                set_header(chart, 'VIDEO', out)


def step_separate(queue, job, folder, work):
    audio = make_instrumentals.song_audio(folder)
    target = os.path.join(folder, os.path.splitext(audio)[0]
                          + make_instrumentals.INSTRUMENTAL_TAG + '.mp3')
    vocals = os.path.join(work, 'vocals.wav')
    queue.update(job['id'], detail='Demucs, about a minute and a half')
    try:
        make_instrumentals.separate(DEMUCS, os.path.join(folder, audio), target,
                                    DEMUCS_JOBS, vocals_to=vocals)
    except subprocess.CalledProcessError as exc:
        tail = (exc.stderr or b'').decode(errors='replace').strip().splitlines()[-1:] or ['']
        raise JobError(f'Demucs failed: {tail[0][:200]}') from exc
    return vocals


def step_timing(queue, job, folder, vocals):
    chart = chart_file(folder)
    try:
        result = timing.check(vocals, chart)
    except (ValueError, subprocess.SubprocessError) as exc:
        return {'verdict': 'unsure', 'shift': 0, 'why': str(exc)[:200], 'applied': False}
    result['windows'] = len(result['windows'])
    if 'farWindows' in result:
        result['farWindows'] = len(result['farWindows'])
    result['applied'] = False
    if result['verdict'] == 'fix':
        data = open(chart, 'rb').read()
        # The chart as USDB had it, before the one edit made without a person.
        back_up(os.path.basename(folder), chart, data)
        old, new, rebuilt = shift_bytes(data, result['shift'] * 1000)
        with open(chart, 'wb') as fh:
            fh.write(rebuilt)
        result.update(applied=True, gapFrom=old, gapTo=new)
    return result


def step_publish(queue, job, folder):
    name = os.path.basename(folder)
    entry, why = scan_songs.scan_folder(os.path.dirname(folder), name)
    if not entry:
        raise JobError(f'the game cannot read this song: {why}')
    if key(name) in library_names():
        raise JobError(f'"{name}" is already in the library; nothing was changed')
    hidden = os.path.join(SONGS, f'.songd-{job["id"]}')
    shutil.rmtree(hidden, ignore_errors=True)
    shutil.copytree(folder, hidden)
    final = os.path.join(SONGS, name)
    if os.path.exists(final):               # appeared while copying
        shutil.rmtree(hidden, ignore_errors=True)
        raise JobError(f'"{name}" is already in the library; nothing was changed')
    os.rename(hidden, final)
    scan_songs.upsert_entry(MANIFEST, entry)
    return name


def process(queue, job):
    work = os.path.join(STATE, 'work', str(job['id']))
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work)
    try:
        def at(step):
            queue.check(job['id'])
            queue.update(job['id'], step=step, detail=None)
        at('download')
        folder = step_download(queue, job, work)
        name = os.path.basename(folder)
        queue.update(job['id'], folder=name)
        if key(name) in library_names():
            raise JobError(f'"{name}" is already in the library')
        at('fix')
        step_fix(queue, job, folder)
        at('separate')
        vocals = step_separate(queue, job, folder, work)
        at('timing')
        result = step_timing(queue, job, folder, vocals)
        queue.update(job['id'], timing=json.dumps(result))
        os.remove(vocals)
        at('publish')
        step_publish(queue, job, folder)
        queue.update(job['id'], state='done', step=None, detail=None)
    finally:
        shutil.rmtree(work, ignore_errors=True)


def worker(queue):
    while True:
        job = queue.next()
        if not job:
            queue.wake.wait(30)
            queue.wake.clear()
            continue
        queue.update(job['id'], state='running', error=None, log='')
        queue.log(job['id'], f'job {job["id"]}: USDB {job["usdb_id"]} {job["artist"]} - {job["title"]}')
        try:
            process(queue, job)
        except Cancelled:
            queue.update(job['id'], state='cancelled', step=None, detail=None)
        except JobError as exc:
            queue.log(job['id'], f'FAILED: {exc}')
            queue.update(job['id'], state='failed', error=str(exc), detail=None)
        except Exception as exc:  # noqa: BLE001  a bug in one job must not stop the queue
            queue.log(job['id'], traceback.format_exc())
            queue.update(job['id'], state='failed', error=f'{type(exc).__name__}: {exc}'[:300],
                         detail=None)
        finally:
            queue.cancelled.discard(job['id'])


# ---------------------------------------------------------------- applying a suggestion

def apply_timing(queue, job):
    """The admin's one press on a suggestion: shift the published chart."""
    result = json.loads(job['timing'] or 'null')
    if job['state'] != 'done' or not result or result.get('applied') or not result.get('shift'):
        raise JobError('there is no timing suggestion to apply')
    folder = os.path.join(SONGS, job['folder'] or '')
    if not job['folder'] or not os.path.isdir(folder):
        raise JobError('the song is not in the library any more')
    chart = chart_file(folder)
    data = open(chart, 'rb').read()
    old, new, rebuilt = shift_bytes(data, result['shift'] * 1000)
    back_up(job['folder'], chart, data)
    tmp = chart + '.tmp'
    with open(tmp, 'wb') as fh:
        fh.write(rebuilt)
    os.replace(tmp, chart)
    entry, why = scan_songs.scan_folder(SONGS, job['folder'])
    if entry:
        scan_songs.upsert_entry(MANIFEST, entry)
    result.update(applied=True, gapFrom=old, gapTo=new)
    queue.update(job['id'], timing=json.dumps(result))
    queue.log(job['id'], f'GAP {old:.0f} -> {new:.0f} applied by the admin')


# ---------------------------------------------------------------- HTTP

class Usdb:
    """One signed-in session for searching, made on first use."""
    lock = threading.Lock()
    session = None

    @classmethod
    def search(cls, **kwargs):
        import usdb    # the syncer is heavy; only searching needs it in-process
        with cls.lock:
            for attempt in (1, 2):
                if cls.session is None:
                    cls.session = usdb.login()
                try:
                    return usdb.search(cls.session, **kwargs)
                except Exception:   # noqa: BLE001  a stale session: sign in again, once
                    cls.session = None
                    if attempt == 2:
                        raise
        return [], False


def usdb_page_size():
    import usdb
    return usdb.SEARCH_LIMIT


def public(job):
    out = {k: job[k] for k in ('id', 'artist', 'title', 'state', 'step', 'detail', 'error',
                               'folder', 'created', 'updated')}
    out['usdbId'] = job['usdb_id']
    out['timing'] = json.loads(job['timing']) if job['timing'] else None
    return out


class Handler(BaseHTTPRequestHandler):
    server_version = 'songd'
    queue: Queue = None

    def reply(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('content-type', 'application/json; charset=utf-8')
        self.send_header('cache-control', 'no-store')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def who(self):
        """The caller, if it is the admin; otherwise None (and replied)."""
        who = caller(self.headers)
        if who and who in admins():
            return who
        self.reply(403, {'error': 'not the admin'})
        return None

    def do_GET(self):                                   # noqa: N802
        url = urlparse(self.path)
        if url.path == f'{PREFIX}/me':
            who = caller(self.headers)
            admin = bool(who) and who in admins()
            if not admin:
                self.log_message('/me: not the admin (the caller is %s)', kind(who))
            return self.reply(200, {'admin': admin, 'usdb': admin and bool(
                os.environ.get('USDB_USER') and os.environ.get('USDB_PASSWORD'))})
        if not url.path.startswith(PREFIX + '/') or not self.who():
            return None if url.path.startswith(PREFIX + '/') else self.reply(404, {})
        parts = url.path[len(PREFIX) + 1:].split('/')
        if parts == ['search']:
            args = {k: v[0] for k, v in parse_qs(url.query).items()}
            try:
                start = max(0, min(int(args.get('start') or 0), 100_000))
            except ValueError:
                start = 0
            try:
                results, more = Usdb.search(
                    query=args.get('q', '')[:100], language=args.get('language', '')[:40],
                    order=args.get('order', 'views'), start=start)
            except Exception as exc:  # noqa: BLE001
                return self.reply(502, {'error': f'USDB: {exc}'[:300]})
            have = library_names()
            active = {j['usdb_id']: j['state'] for j in self.queue.rows(
                'SELECT usdb_id, state FROM jobs WHERE state IN (\'queued\', \'running\', \'done\')')}
            for r in results:
                r['inLibrary'] = key(f"{r['artist']} - {r['title']}") in have
                r['job'] = active.get(r['usdbId'])
            # Where the next page starts, counted in USDB's rows: the rows shown
            # are fewer once duplicates are dropped, and USDB's own order has
            # ties (a page of 5.0 ratings), so a page can repeat a song.
            return self.reply(200, {'results': results, 'more': more,
                                    'next': start + usdb_page_size()})
        if parts == ['jobs']:
            jobs = self.queue.rows('SELECT * FROM jobs ORDER BY id DESC LIMIT 60')
            return self.reply(200, {'jobs': [public(j) for j in jobs]})
        if len(parts) == 3 and parts[0] == 'jobs' and parts[2] == 'log' and parts[1].isdigit():
            job = self.queue.get(int(parts[1]))
            return self.reply(200, {'log': job['log']}) if job else self.reply(404, {})
        return self.reply(404, {'error': 'not found'})

    def do_POST(self):                                  # noqa: N802
        url = urlparse(self.path)
        if not url.path.startswith(PREFIX + '/'):
            return self.reply(404, {})
        who = self.who()
        if not who:
            return None
        # A cross-site form cannot send JSON without a CORS preflight, which
        # nothing here answers: the admin's session cannot be used from
        # another site to queue or cancel anything.
        if not (self.headers.get('content-type') or '').startswith('application/json'):
            return self.reply(415, {'error': 'send JSON'})
        length = int(self.headers.get('content-length') or 0)
        if length > MAX_BODY:
            return self.reply(400, {'error': 'too big'})
        try:
            body = json.loads(self.rfile.read(length) or b'{}')
        except ValueError:
            return self.reply(400, {'error': 'bad JSON'})
        parts = url.path[len(PREFIX) + 1:].split('/')

        if parts == ['jobs']:
            try:
                usdb_id = int(body['usdbId'])
                artist, title = str(body.get('artist', ''))[:200], str(body.get('title', ''))[:200]
            except (KeyError, TypeError, ValueError):
                return self.reply(400, {'error': 'bad request'})
            if usdb_id <= 0:
                return self.reply(400, {'error': 'bad request'})
            if self.queue.rows("SELECT id FROM jobs WHERE usdb_id=? AND state IN ('queued','running')",
                               usdb_id):
                return self.reply(409, {'error': 'already queued'})
            job_id = self.queue.add(usdb_id, artist, title, who)
            self.log_message('queued USDB %d (%s - %s) by %s', usdb_id, artist, title, who)
            return self.reply(201, public(self.queue.get(job_id)))

        if len(parts) != 3 or parts[0] != 'jobs' or not parts[1].isdigit():
            return self.reply(404, {'error': 'not found'})
        job = self.queue.get(int(parts[1]))
        if not job:
            return self.reply(404, {'error': 'no such job'})
        action = parts[2]
        if action == 'cancel':
            if job['state'] == 'queued':
                self.queue.update(job['id'], state='cancelled')
            elif job['state'] == 'running':
                self.queue.cancelled.add(job['id'])
            else:
                return self.reply(409, {'error': f'the job is {job["state"]}'})
        elif action == 'retry':
            if job['state'] not in ('failed', 'cancelled'):
                return self.reply(409, {'error': f'the job is {job["state"]}'})
            self.queue.update(job['id'], state='queued', error=None, step=None, timing=None)
            self.queue.wake.set()
        elif action == 'dismiss':
            if job['state'] not in FINISHED:
                return self.reply(409, {'error': f'the job is {job["state"]}'})
            with self.queue.lock:
                self.queue.db.execute('DELETE FROM jobs WHERE id=?', (job['id'],))
            return self.reply(200, {'ok': True})
        elif action == 'apply-timing':
            try:
                apply_timing(self.queue, job)
            except JobError as exc:
                return self.reply(409, {'error': str(exc)})
            self.log_message('timing applied to %s by %s', job['folder'], who)
        else:
            return self.reply(404, {'error': 'not found'})
        return self.reply(200, public(self.queue.get(job['id'])))

    def log_message(self, fmt, *args):
        sys.stderr.write(f'{self.log_date_time_string()} {fmt % args}\n')
        sys.stderr.flush()


def main():
    for name, path in (('SONGS', SONGS), ('STATE', STATE)):
        if not os.path.isdir(path):
            print(f'{name} is not a directory: {path}', file=sys.stderr)
            return 1
    os.makedirs(os.path.join(STATE, 'work'), exist_ok=True)
    queue = Queue(os.path.join(STATE, 'songd.db'))
    Handler.queue = queue
    threading.Thread(target=worker, args=(queue,), daemon=True, name='worker').start()
    print(f'songd on :{PORT}  songs={SONGS}  admins={len(admins())}  '
          f'usdb={"yes" if os.environ.get("USDB_USER") else "NO LOGIN"}',
          file=sys.stderr, flush=True)
    ThreadingHTTPServer(('0.0.0.0', PORT), Handler).serve_forever()
    return 0


if __name__ == '__main__':
    sys.exit(main())

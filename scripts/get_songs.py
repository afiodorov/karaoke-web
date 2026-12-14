#!/usr/bin/env python3
"""Get songs for a library of your own: search USDB, and add what you pick.

What the hosted site's "Add songs" does on its server (songd.py), from a
command line, into a folder on this computer — the folder the app's "Use
songs on this computer" then opens. Each song goes through the same steps:

  download      the chart from USDB, the audio and video it points to
  fix           audio into MP3, video into H.264: what browsers play
  separate      Demucs: the "[INSTR]" track, for singing without the vocals
  timing        the chart against the separated vocals; a GAP that is clearly
                off is corrected, the original chart kept in .chart-backups
  into place    the song folder, whole, into the library

    get_songs.py check                          # what is set up, what is missing
    get_songs.py search "abba - dancing queen"  # or an artist, or a title
    get_songs.py search --language Spanish      # the most sung, in a language
    get_songs.py add 3715 12345                 # by the numbers search printed
    get_songs.py add 3715 --no-instrumental     # quicker; no vocals-off for it

The library is --songs, or $SONGS, or ~/songs. A song already there is left
alone and said so. Nothing in the library is ever changed or replaced.

Needs, once (.claude/skills/get-songs/SKILL.md walks through all of it):

  ffmpeg        on the PATH
  USDB Syncer   pip-installed in the Python that runs this script
  a USDB login  free, at usdb.animux.de. USDB_USER and USDB_PASSWORD in the
                environment, or as two lines in ~/.config/sing/usdb.env
  Demucs        optional, for the instrumentals: a `demucs` command in a
                virtualenv of its own — $DEMUCS, ~/.venvs/demucs, or the PATH
"""
import argparse
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

LOGIN_FILE = os.path.join(os.path.expanduser('~'), '.config', 'sing', 'usdb.env')


def load_login():
    """USDB_USER and USDB_PASSWORD from the file, where the environment has none."""
    try:
        with open(LOGIN_FILE, encoding='utf-8') as fh:
            for line in fh:
                name, sep, value = line.strip().partition('=')
                if sep and name in ('USDB_USER', 'USDB_PASSWORD', 'YT_COOKIES'):
                    os.environ.setdefault(name, value.strip().strip('"\''))
    except OSError:
        pass


def find_demucs():
    for path in (os.environ.get('DEMUCS'), '~/.venvs/demucs/bin/demucs',
                 '~/.venvs/demucs/Scripts/demucs.exe'):
        if path and os.path.isfile(os.path.expanduser(path)):
            return os.path.expanduser(path)
    return shutil.which('demucs')


def songs_dir(args):
    return os.path.abspath(os.path.expanduser(args.songs or os.environ.get('SONGS') or '~/songs'))


class Progress:
    """What songd's steps report to, when there is no queue: the terminal."""
    cancelled = ()

    def update(self, _job, **fields):
        if fields.get('detail'):
            print(f'    {fields["detail"]}', flush=True)

    def log(self, _job, _line):
        pass

    def check(self, _job):
        pass


def check(args):
    """Say what is ready. Returns whether songs can be added at all."""
    ok = True

    def say(good, what, how=''):
        nonlocal ok
        print(f'  {"ok     " if good else "MISSING"}  {what}' + (f'\n           {how}' if how and not good else ''))
        return good

    ok &= say(bool(shutil.which('ffmpeg') and shutil.which('ffprobe')), 'ffmpeg',
              'install it: brew install ffmpeg (Mac), winget install ffmpeg (Windows), apt install ffmpeg')
    try:
        import usdb  # noqa: F401
        syncer = True
    except Exception as exc:  # noqa: BLE001  whatever stops the import is the answer
        syncer = False
        why = f'{type(exc).__name__}: {exc}'
    ok &= say(syncer, 'USDB Syncer' if syncer else f'USDB Syncer ({why[:120]})',
              f'in this Python: {sys.executable} -m pip install usdb_syncer==0.26.0')
    have_login = bool(os.environ.get('USDB_USER') and os.environ.get('USDB_PASSWORD'))
    ok &= say(have_login, 'a USDB login',
              f'make a free account at https://usdb.animux.de and put two lines in {LOGIN_FILE}:\n'
              '             USDB_USER=your name there\n             USDB_PASSWORD=your password there')
    if syncer and have_login:
        try:
            usdb.login()
            say(True, f'USDB accepts the login of {os.environ["USDB_USER"]}')
        except Exception as exc:  # noqa: BLE001
            ok &= say(False, f'USDB accepts the login ({exc})', f'check the two lines in {LOGIN_FILE}')
    demucs = find_demucs()
    say(bool(demucs), f'Demucs, for instrumentals ({demucs})' if demucs else 'Demucs, for instrumentals',
        'optional: without it songs are added with no vocals-off track. '
        'See .claude/skills/get-songs/SKILL.md')
    folder = songs_dir(args)
    have = len([n for n in os.listdir(folder) if not n.startswith('.')]) if os.path.isdir(folder) else 0
    print(f'  library  {folder}: ' + (f'{have} songs' if os.path.isdir(folder) else 'not there yet; made on the first add'))
    return ok


def search(args):
    import usdb
    import songd
    rows, more = usdb.search(usdb.login(), args.query or '', args.language or '', args.order)
    songd.SONGS = songs_dir(args)
    have = songd.library_names()
    if not rows:
        print('Nothing on USDB by that name.')
        return
    for r in rows[:args.limit]:
        mine = '  (have it)' if songd.key(f'{r["artist"]} - {r["title"]}') in have else ''
        about = ', '.join(str(x) for x in (r['language'], r['year'] or '', f'★{r["rating"]:.1f}' if r['rating'] else '',
                                           f'{r["views"]} views', 'golden notes' if r['golden'] else '') if x)
        print(f'{r["usdbId"]:>7}  {r["artist"]} - {r["title"]}{mine}\n         {about}')
    if more or len(rows) > args.limit:
        print('There are more: narrow it down, as "Artist - Title".')


def add_one(usdb_id, library, demucs, jobs):
    import songd
    import gapd
    songd.SONGS = library
    gapd.BACKUPS = os.path.join(library, '.chart-backups')
    queue, job = Progress(), {'id': f'cli-{usdb_id}', 'usdb_id': usdb_id}
    with tempfile.TemporaryDirectory(prefix='sing-get-') as work:
        print('  downloading', flush=True)
        folder = songd.step_download(queue, job, work)
        name = os.path.basename(folder)
        if songd.key(name) in songd.library_names():
            print(f'  "{name}" is already in the library; left as it is')
            return name
        print(f'  {name}\n  checking formats', flush=True)
        songd.step_fix(queue, job, folder)
        if demucs:
            print('  separating the vocals (a minute or two, more on an old computer)', flush=True)
            songd.DEMUCS, songd.DEMUCS_JOBS = demucs, jobs
            vocals = songd.step_separate(queue, job, folder, work)
            print('  checking the timing', flush=True)
            timing = songd.step_timing(queue, job, folder, vocals)
            if timing.get('applied'):
                print(f'    words moved {timing["shift"]:+.2f} s (GAP {timing["gapFrom"]:.0f} → {timing["gapTo"]:.0f})')
            elif timing.get('verdict') == 'ok':
                print('    on time')
            elif timing.get('verdict') == 'suggest':
                print(f'    maybe {timing["shift"]:+.2f} s off, not sure enough to change it: '
                      'the tuning keys in Settings fix it by ear')
            else:
                print(f'    could not tell ({timing.get("verdict")}); sing it and see')
        import scan_songs
        entry, why = scan_songs.scan_folder(work, name)
        if not entry:
            raise songd.JobError(f'the game cannot read this song: {why}')
        os.makedirs(library, exist_ok=True)
        hidden = os.path.join(library, f'.getting-{usdb_id}')
        shutil.rmtree(hidden, ignore_errors=True)
        shutil.copytree(folder, hidden)
        os.rename(hidden, os.path.join(library, name))
        print(f'  added: {os.path.join(library, name)}')
        return name


def add(args):
    import songd
    library = songs_dir(args)
    demucs = None if args.no_instrumental else find_demucs()
    if not demucs and not args.no_instrumental:
        print('No Demucs here, so these songs get no vocals-off track. (get_songs.py check says how.)')
    failed = []
    for usdb_id in args.ids:
        print(f'USDB {usdb_id}', flush=True)
        try:
            add_one(usdb_id, library, demucs, args.jobs)
        except (songd.JobError, subprocess.SubprocessError, OSError) as exc:
            print(f'  FAILED: {exc}')
            failed.append(usdb_id)
    if failed:
        sys.exit(f'{len(failed)} of {len(args.ids)} failed: {" ".join(map(str, failed))}')


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('--songs', help='the library folder (default: $SONGS, else ~/songs)')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('check', help='what is set up, and what is missing')
    find = sub.add_parser('search', help='look on USDB')
    find.add_argument('query', nargs='?', help='"Artist - Title", an artist, or a title')
    find.add_argument('--language')
    find.add_argument('--order', choices=('views', 'rating', 'new'), default='views')
    find.add_argument('--limit', type=int, default=20)
    get = sub.add_parser('add', help='download songs into the library')
    get.add_argument('ids', nargs='+', type=int, help='the numbers search printed')
    get.add_argument('--no-instrumental', action='store_true', help='skip Demucs and the timing check')
    get.add_argument('--jobs', type=int, default=os.cpu_count() or 4, help='Demucs worker threads')
    args = parser.parse_args()
    load_login()
    if args.command == 'check':
        sys.exit(0 if check(args) else 1)
    {'search': search, 'add': add}[args.command](args)


if __name__ == '__main__':
    main()

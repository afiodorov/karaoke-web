#!/usr/bin/env python3
"""USDB, through USDB Syncer used as a library: search, and download one song.

USDB Syncer (github.com/bohning/usdb_syncer) is a desktop app, but its
scraper and its download routine need no screen. This drives them headless:

  usdb.py search "back to black"      # JSON list of songs
  usdb.py download 12345 <folder>     # the song folder, made inside <folder>

USDB shows nothing to a visitor who is not signed in, so both need
USDB_USER and USDB_PASSWORD in the environment.

YouTube asks a server's address to "sign in to confirm you're not a bot".
With YT_COOKIES naming a cookies.txt (Netscape format) from a signed-in
browser, a download that meets that check is retried with those cookies, via
the syncer's own DangerouslyUseYtCookies and GetYtCookies hooks. Use a spare
Google account: YouTube may suspend one that downloads a lot.

A download runs in a process of its own (songd starts one per job): the
syncer keeps global state and posts Qt events, and a process is what Cancel
can stop cleanly. Search is cheap and runs inside songd, on one session.
"""
import dataclasses
import json
import logging
import os
import sys
import tempfile
from pathlib import Path

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')

from requests import Session  # noqa: E402

from usdb_syncer import SongId, download_options, settings, usdb_scraper  # noqa: E402
from usdb_syncer.usdb_scraper import RequestMethod  # noqa: E402

SEARCH_LIMIT = 50


class LoginError(Exception):
    pass


def login():
    """A requests session signed in to USDB, or LoginError."""
    user, password = os.environ.get('USDB_USER', ''), os.environ.get('USDB_PASSWORD', '')
    if not user or not password:
        raise LoginError('USDB_USER and USDB_PASSWORD are not set')
    session = Session()
    if not usdb_scraper.login_to_usdb(session, user, password):
        raise LoginError(f'USDB refused the login of {user!r}')
    return session


def _list(session, content_filter):
    html = usdb_scraper.get_usdb_page(
        'index.php', RequestMethod.POST, params={'link': 'list'},
        payload={'order': 'views', 'ud': 'desc', 'limit': str(SEARCH_LIMIT),
                 'details': '1', 'start': '0', **content_filter},
        session=session)
    return list(usdb_scraper._parse_songs_from_songlist(html))  # noqa: SLF001


def search(session, query):
    """Songs whose artist or title matches, most viewed first.

    "Artist - Title" searches both fields at once; anything else is tried as an
    artist and as a title.
    """
    query = ' '.join(query.split())
    if not query:
        return []
    if ' - ' in query:
        artist, title = (part.strip() for part in query.split(' - ', 1))
        filters = [{'interpret': artist, 'title': title}]
    else:
        filters = [{'interpret': query}, {'title': query}]
    found = {}
    for content_filter in filters:
        for song in _list(session, content_filter):
            found[int(song.song_id)] = song
    rows = sorted(found.values(), key=lambda s: -s.views)
    return [{
        'usdbId': int(s.song_id), 'artist': s.artist, 'title': s.title,
        'language': s.language, 'year': s.year, 'edition': s.edition,
        'rating': s.rating, 'views': s.views, 'golden': s.golden_notes,
    } for s in rows[:SEARCH_LIMIT]]


def options(song_dir):
    """The syncer's defaults, with what this library needs: MP3 audio (the
    one format every browser plays), H.264 video for the same reason, and
    our own folder."""
    base = download_options.download_options()
    return dataclasses.replace(
        base,
        song_dir=Path(song_dir),
        notify_discord=False,
        browser=settings.Browser.NONE,
        audio_options=dataclasses.replace(
            base.audio_options, format=settings.AudioFormat.MP3,
            normalization=settings.AudioNormalization.DISABLE, separation=False),
        video_options=dataclasses.replace(
            base.video_options, format=settings.VideoContainer.MP4_AVC,
            reencode_format=None),
    )


def use_youtube_cookies(path):
    """Retry YouTube's bot check with the cookies in `path`."""
    from http.cookiejar import MozillaCookieJar

    from usdb_syncer import hooks
    from usdb_syncer.constants import YtErrorMsg

    def retry_on(messages):
        messages.add(YtErrorMsg.YT_CONFIRM_NOT_BOT)

    def add_cookies(jar):
        saved = MozillaCookieJar(path)
        saved.load(ignore_discard=True, ignore_expires=True)
        for cookie in saved:
            jar.set_cookie(cookie)

    hooks.DangerouslyUseYtCookies.subscribe(retry_on)
    hooks.GetYtCookies.subscribe(add_cookies)


def download(song_id, dest):
    """Download one song into a new folder under `dest`; return its path."""
    from PySide6 import QtCore  # the syncer posts Qt events, which need an app

    from usdb_syncer import db, song_loader, utils
    from usdb_syncer.usdb_song import UsdbSong

    QtCore.QCoreApplication.instance() or QtCore.QCoreApplication([])
    logging.basicConfig(level=logging.INFO, stream=sys.stderr,
                        format='%(levelname)s %(message)s')
    usdb_scraper.SessionManager._session = login()  # noqa: SLF001
    cookies = os.environ.get('YT_COOKIES', '')
    if cookies and os.path.isfile(cookies):
        use_youtube_cookies(cookies)
    dest = Path(dest)
    dest.mkdir(parents=True, exist_ok=True)
    before = {p.name for p in dest.iterdir()}
    song = UsdbSong(song_id=SongId(song_id), usdb_mtime=0, artist='', title='', genre='',
                    language='', creator='', edition='', golden_notes=False, rating=0,
                    views=0, sample_url='')
    with tempfile.TemporaryDirectory(prefix='usdb-db-') as tmp:
        utils.AppPaths.db = Path(tmp, 'usdb_syncer.db')
        with db.managed_connection(utils.AppPaths.db):
            with db.transaction():
                song.upsert()
            # _run_inner, not run(): run() logs a failure and returns as if
            # nothing happened, and a job has to know it failed.
            loader = song_loader._SongLoader(song, options(dest))  # noqa: SLF001
            loader._run_inner()  # noqa: SLF001
    made = [p for p in dest.iterdir() if p.is_dir() and p.name not in before]
    if len(made) != 1:
        raise RuntimeError(f'expected one new song folder, found {len(made)}')
    return made[0]


def main():
    if len(sys.argv) == 3 and sys.argv[1] == 'search':
        print(json.dumps(search(login(), sys.argv[2]), ensure_ascii=False, indent=1))
    elif len(sys.argv) == 4 and sys.argv[1] == 'download':
        # Marked, because the syncer's own logging shares the output.
        print(f'FOLDER {download(int(sys.argv[2]), sys.argv[3])}', flush=True)
    else:
        sys.exit(__doc__.split('\n\n')[2])


if __name__ == '__main__':
    try:
        main()
    except LoginError as exc:
        sys.exit(f'login: {exc}')

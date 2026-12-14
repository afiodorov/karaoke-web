---
name: get-songs
description: Get karaoke songs onto this computer for the Sing app - set up the downloader once, search USDB, download the songs the person asks for with a vocals-off track, and point them at "Use songs on this computer". Use when someone wants songs to sing, asks how to get or add songs, names a song or artist they want, or has an empty song folder.
---

# Getting songs for Sing

The person asking probably does not program. They want to sing a song. Do the
setup for them, run the commands yourself, and tell them in plain words what
is happening and what they need to do — which is two things only: make a free
USDB account, and at the end pick a folder in their browser.

Everything goes through one script, `scripts/get_songs.py` in this
repository. It downloads a song's chart from USDB (usdb.animux.de, the
UltraStar song database) and its audio and video from where USDB points
(YouTube, mostly), makes a vocals-off track, checks the words are in time,
and puts the song folder into their library. Read its docstring before the
first run.

## 1. See what is there

```
~/.venvs/sing-songs/bin/python scripts/get_songs.py check
```

(`~/.venvs/sing-songs/Scripts/python.exe` on Windows.) If that Python does not
exist, nothing is set up: go to step 2. Otherwise `check` lists what is ok and
what is MISSING, with the fix for each; do only those.

The library is `~/songs` unless they keep songs elsewhere — ask once, and
pass `--songs <folder>` before the command every time if so.

## 2. Set up, once

Use `uv` for the Python parts; install it first if `uv --version` fails
(`curl -LsSf https://astral.sh/uv/install.sh | sh`, `brew install uv`, or
`winget install astral-sh.uv`).

**ffmpeg** — `brew install ffmpeg`, `winget install ffmpeg`, or
`sudo apt install ffmpeg`.

**USDB Syncer**, the downloader, in its own environment:

```
uv venv -p 3.12 ~/.venvs/sing-songs
VIRTUAL_ENV=~/.venvs/sing-songs uv pip install usdb_syncer==0.26.0
```

**Demucs**, which takes the vocals out. Optional but worth it: it is what the
no-vocals button needs. It is a 2–4 GB install and cannot share the
environment above (it needs an older numpy), so say that it takes a few
minutes and ask before starting:

```
uv venv -p 3.11 ~/.venvs/demucs
VIRTUAL_ENV=~/.venvs/demucs uv pip install \
    torch==2.0.1 torchaudio==2.0.2 demucs==4.0.1 soundfile "numpy<2" "setuptools<81"
```

On Linux without an NVIDIA card add
`--index-url https://download.pytorch.org/whl/cpu --extra-index-url https://pypi.org/simple --index-strategy unsafe-best-match`
before the package names, or it downloads gigabytes of GPU libraries. The
first song also downloads Demucs's model, once.

**A USDB login.** USDB shows nothing to visitors, so they need an account:
free, at https://usdb.animux.de (Register). This is theirs to do — do not
make one for them. The login goes in `~/.config/sing/usdb.env`:

```
USDB_USER=their name there
USDB_PASSWORD=their password there
```

Prefer that they type the password into that file themselves; create the file
with the two names and tell them where it is. If they give you the password
in the chat instead, write it there, `chmod 600` the file, and do not repeat
it back. Never put it in a command line or in the repository.

Run `check` again. Carry on when everything but (optionally) Demucs is ok.

## 3. Find the songs

```
~/.venvs/sing-songs/bin/python scripts/get_songs.py search "abba - dancing queen"
~/.venvs/sing-songs/bin/python scripts/get_songs.py search "shakira"
~/.venvs/sing-songs/bin/python scripts/get_songs.py search --language Spanish --limit 30
```

"Artist - Title" searches both; plain text is tried as an artist and as a
title. Each result has a number, and `(have it)` if it is in their library.

USDB often has several charts of one song. Pick for them rather than asking:
the plain version over "(Duet)", "[Karaoke]", "(Live)" or "[VIDEO]" variants
unless they asked for one, then golden notes, a higher rating, more views.
Ask only when it is really unclear which song they mean. If they just want
"some songs", search by the languages they sing in and offer a short list.

## 4. Download them

```
~/.venvs/sing-songs/bin/python scripts/get_songs.py add 3715 12345
```

One to three minutes a song with Demucs, most of it the vocals being
separated; run a long list in the background and report as songs finish.
`--no-instrumental` skips Demucs: seconds a song, but no vocals-off for it.

What the output means, in the words to pass on:

- `added: …` — done.
- `already in the library` — nothing was changed.
- `words moved +0.40 s` — the chart was out of time and was corrected; the
  original is kept in `.chart-backups` inside the library.
- `maybe … off, not sure enough to change it` — it may be slightly out of
  time. If it feels off when sung, Settings → Chart tuning keys fixes it by
  ear.
- `FAILED: … Sign in to confirm you're not a bot` — YouTube is refusing this
  computer for now. Wait an hour and try again, or try another chart of the
  same song. (`YT_COOKIES=<cookies.txt>` in `usdb.env` is the way around it;
  it uses their Google account, so explain that and let them decide.)
- `FAILED` on anything else — try the next chart of the same song from the
  search before giving up on it.

Songs they already have without a vocals-off track: with Demucs installed,
`DEMUCS=~/.venvs/demucs/bin/demucs python3 scripts/make_instrumentals.py <library>`
adds one beside each song and changes nothing else.

## 5. Sing

Tell them, in these words or close to them:

1. Open the Sing site in Chrome, Edge, Firefox or Safari on this computer
   (not a phone).
2. Choose **Use songs on this computer** and pick the folder — give its full
   path, e.g. `/Users/ana/songs`.
3. Chrome and Edge remember the folder. After adding more songs later, click
   **Songs: …** at the top and pick it again to see them.

The songs never leave their computer: the site plays them straight from the
folder.

## Do not

- Do not change or delete anything already in their library. The script
  only adds; keep it that way by hand too.
- Do not upload their songs anywhere or commit them to a repository.
- Do not run `npm run dev` or touch the app's code for this. Getting songs
  needs only the script.

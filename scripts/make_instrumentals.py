#!/usr/bin/env python3
"""Make a no-vocals version of each song, for the M key while singing.

For every song folder in the library, runs Demucs on the song's audio and
writes "<audio name> [INSTR].mp3" beside it. scan_songs.py picks that file up
as the song's `instrumental`.

ADDS FILES TO THE LIBRARY, and nothing else. The original audio and the chart
are never opened for writing, an existing [INSTR] file is never replaced, and
each new file appears whole or not at all (written as .part, then renamed).
Delete the [INSTR] files and the library is exactly as it was.

Needs Demucs and ffmpeg. Demucs is heavy (PyTorch), so it lives in its own
virtualenv and this script calls its command line rather than importing it:

    uv venv -p 3.11 ~/.venvs/demucs
    VIRTUAL_ENV=~/.venvs/demucs uv pip install \\
        --index-url https://download.pytorch.org/whl/cpu \\
        --extra-index-url https://pypi.org/simple \\
        torch==2.0.1 torchaudio==2.0.2 demucs soundfile "numpy<2"

    DEMUCS=~/.venvs/demucs/bin/demucs python3 -I scripts/make_instrumentals.py ~/songs
    ... --only "Back To Black"     # folders whose name contains this
    ... --dry-run                  # say what would be made

About 75 s per four-minute song on 12 CPU cores; a GPU is much faster.

Why Demucs writes WAV and ffmpeg encodes: Demucs's own MP3 writer leaves the
encoder's ~25 ms of priming silence unmarked, so the instrumental plays 25 ms
behind the recording. ffmpeg's LAME header records that delay and the browser
trims it, and the two files then line up to the sample.
"""
import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import time

INSTRUMENTAL_TAG = " [INSTR]"
AUDIO_EXTS = (".mp3", ".m4a", ".ogg", ".opus")


def read_headers(path):
    raw = open(path, "rb").read()
    for enc in ("utf-8-sig", "utf-8", "cp1252", "latin-1"):
        try:
            text = raw.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    headers = {}
    for line in text.splitlines():
        if line.startswith("#"):
            k, _, v = line[1:].partition(":")
            headers[k.strip().upper()] = v.strip()
        elif line.strip():
            break
    return headers


def song_audio(folder):
    """The song's own audio file, the way scan_songs.py chooses it."""
    entries = os.listdir(folder)
    txts = sorted(f for f in entries if f.lower().endswith(".txt"))
    if not txts:
        return None
    headers = read_headers(os.path.join(folder, txts[0]))
    lower = {e.lower(): e for e in entries}
    for key in ("MP3", "AUDIO"):
        name = headers.get(key)
        if name and name.lower() in lower:
            return lower[name.lower()]
    cands = sorted(f for f in entries if f.lower().endswith(AUDIO_EXTS)
                   and not os.path.splitext(f)[0].endswith(INSTRUMENTAL_TAG))
    return cands[0] if cands else None


def separate(demucs, source, target, jobs, vocals_to=None):
    """Write the instrumental to `target`; with `vocals_to`, keep the vocals
    stem there too, as WAV (the song pipeline times the chart against it)."""
    with tempfile.TemporaryDirectory(prefix="instr-") as tmp:
        subprocess.run(
            [demucs, "--two-stems=vocals", "-n", "htdemucs", "-j", str(jobs),
             "-o", tmp, "--filename", "{stem}.{ext}", source],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )
        wav = os.path.join(tmp, "htdemucs", "no_vocals.wav")
        part = target + ".part"
        try:
            subprocess.run(
                ["ffmpeg", "-v", "error", "-y", "-i", wav,
                 "-c:a", "libmp3lame", "-b:a", "192k", "-f", "mp3", part],
                check=True,
            )
            os.rename(part, target)
            if vocals_to:
                shutil.move(os.path.join(tmp, "htdemucs", "vocals.wav"), vocals_to)
        finally:
            if os.path.exists(part):
                os.remove(part)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("songs", nargs="?", default="~/songs")
    parser.add_argument("--only", help="only folders whose name contains this")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--jobs", type=int, default=4, help="Demucs worker threads")
    args = parser.parse_args()

    root = os.path.abspath(os.path.expanduser(args.songs))
    demucs = os.path.expanduser(os.environ.get("DEMUCS", "demucs"))
    if not args.dry_run:
        for tool in (demucs, "ffmpeg"):
            if not shutil.which(tool):
                sys.exit(f"{tool} not found (set DEMUCS to the demucs command)")

    todo = []
    for name in sorted(os.listdir(root)):
        folder = os.path.join(root, name)
        if not os.path.isdir(folder) or (args.only and args.only.lower() not in name.lower()):
            continue
        audio = song_audio(folder)
        if not audio:
            continue
        target = os.path.join(folder, os.path.splitext(audio)[0] + INSTRUMENTAL_TAG + ".mp3")
        if os.path.exists(target):
            continue
        todo.append((name, os.path.join(folder, audio), target))

    print(f"{len(todo)} to make")
    failed = []
    for index, (name, source, target) in enumerate(todo, 1):
        print(f"[{index}/{len(todo)}] {name}", end="", flush=True)
        if args.dry_run:
            print()
            continue
        began = time.monotonic()
        try:
            separate(demucs, source, target, args.jobs)
            print(f"  {time.monotonic() - began:.0f} s")
        except subprocess.CalledProcessError as exc:
            detail = (exc.stderr or b"").decode(errors="replace").strip().splitlines()[-1:] or [""]
            print(f"  FAILED: {detail[0]}")
            failed.append(name)
        except KeyboardInterrupt:
            print("  interrupted; nothing half-written was left behind")
            sys.exit(130)

    if failed:
        print(f"{len(failed)} failed:", *failed, sep="\n  ")
        sys.exit(1)


if __name__ == "__main__":
    main()

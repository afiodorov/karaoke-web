#!/usr/bin/env python3
"""Scan an UltraStar song library and emit a JSON manifest.

READ-ONLY on the song library: this script never writes inside it.
Usage: python3 scripts/scan_songs.py ~/songs public/songs.json

SONG_OVERRIDES names the gap overrides file, when it is not the project's
song-overrides.json (on the server, where there is no project).

The shape of each row is the contract with src/types.ts (SongEntry). Change
one and you must change the other, and bump MANIFEST_VERSION in both.
"""
import json
import os
import unicodedata
import sys

SCORE_FACTOR = {":": 1, "*": 2, "F": 0, "R": 1, "G": 2}

# Must equal MANIFEST_VERSION in src/types.ts.
MANIFEST_VERSION = 2


def read_text(path):
    raw = open(path, "rb").read()
    for enc in ("utf-8-sig", "utf-8", "cp1252", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("latin-1", "replace")


def parse(path):
    headers, notes, players, cur = {}, [], 0, 1
    for line in read_text(path).splitlines():
        line = line.rstrip("\n\r")
        if not line.strip():
            continue
        if line.startswith("#"):
            k, _, v = line[1:].partition(":")
            headers[k.strip().upper()] = v.strip()
        elif line[0] == "E":
            break
        elif line[0] == "P":
            players = max(players, 2)
            try:
                cur = int(line[1:].strip())
            except ValueError:
                cur = 1
        elif line[0] in SCORE_FACTOR and len(line) > 1 and line[1] in " \t":
            if cur != 1:
                continue
            parts = line[1:].strip().split(None, 3)
            if len(parts) < 3:
                continue
            try:
                start, dur, tone = int(parts[0]), int(parts[1]), int(parts[2])
            except ValueError:
                continue
            notes.append((line[0], start, dur, tone))
    return headers, notes, players


# The suffix UltraStar song packs use for a backing track with the vocals taken
# out, and the one scripts/make_instrumentals.py writes.
INSTRUMENTAL_TAG = " [INSTR]"
AUDIO_EXTS = (".mp3", ".m4a", ".ogg", ".opus")


def is_instrumental(filename):
    return os.path.splitext(filename)[0].endswith(INSTRUMENTAL_TAG)


def num(headers, key, default=0.0):
    v = headers.get(key, "")
    try:
        return float(v.replace(",", "."))
    except (ValueError, AttributeError):
        return default


def load_overrides():
    """Gap corrections made with the tuning keys, in milliseconds per song id.

    They live in the project, never in the song library, which is read-only
    and has no backup.
    """
    project = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    path = os.environ.get("SONG_OVERRIDES") or os.path.join(project, "song-overrides.json")
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        print(f"ignoring {path}: {exc}", file=sys.stderr)
        return {}
    if not isinstance(data, dict):
        return {}
    # macOS hands back decomposed (NFD) folder names, while anything that
    # writes JSON by hand uses composed (NFC). Match on a single form so an
    # accented title like "Hawái" lines up either way.
    return {
        unicodedata.normalize("NFC", k): v
        for k, v in data.items()
        if isinstance(v, (int, float))
    }


def scan_folder(root, name, overrides=None):
    """One song folder's manifest row, as (entry, None), or (None, why not)."""
    overrides = overrides or {}
    folder = os.path.join(root, name)
    entries = os.listdir(folder)
    txts = [f for f in entries if f.lower().endswith(".txt")]
    if not txts:
        return None, "no .txt"
    txt = sorted(txts)[0]
    try:
        headers, notes, players = parse(os.path.join(folder, txt))
    except Exception as exc:  # noqa: BLE001
        return None, f"parse error: {exc}"
    if not notes:
        return None, "no notes"

    def media(key):
        fn = headers.get(key)
        if fn and fn in entries:
            return fn
        if fn:
            lower = {e.lower(): e for e in entries}
            if fn.lower() in lower:
                return lower[fn.lower()]
        return None

    audio = media("MP3") or media("AUDIO")
    if not audio:
        # Never the backing track: "Song [INSTR].mp3" sorts before
        # "Song.mp3", so without this it would be picked as the song.
        cands = [f for f in entries
                 if f.lower().endswith(AUDIO_EXTS) and not is_instrumental(f)]
        audio = sorted(cands)[0] if cands else None
    if not audio:
        return None, "no audio"

    # The same song with the vocals removed, for singing over without the
    # recording singing along. #INSTRUMENTAL if the chart names one, else
    # "<audio> [INSTR].<ext>" beside the audio.
    instrumental = media("INSTRUMENTAL")
    if not instrumental:
        stem = os.path.splitext(audio)[0] + INSTRUMENTAL_TAG
        instrumental = next(
            (f for f in sorted(entries) if os.path.splitext(f)[0] == stem
             and f.lower().endswith(AUDIO_EXTS)), None)

    bpm = num(headers, "BPM")
    if bpm <= 0:
        return None, "bad BPM"
    beat_dur = 60.0 / (bpm * 4.0)
    gap = num(headers, "GAP") / 1000.0
    last_beat = max(s + d for _, s, d, _ in notes)
    tones = [t for _, _, _, t in notes]
    score_value = sum(d * SCORE_FACTOR[k] for k, _, d, _ in notes)

    entry = {
        "id": name,
        "txt": txt,
        "title": headers.get("TITLE", name),
        "artist": headers.get("ARTIST", ""),
        "language": headers.get("LANGUAGE", ""),
        "genre": headers.get("GENRE", ""),
        "year": headers.get("YEAR", ""),
        "edition": headers.get("EDITION", ""),
        "audio": audio,
        "instrumental": instrumental,
        "video": media("VIDEO"),
        "cover": media("COVER"),
        "background": media("BACKGROUND"),
        "bpm": bpm,
        "gap": gap,
        "start": num(headers, "START"),
        "end": num(headers, "END") / 1000.0 if headers.get("END") else None,
        "videoGap": num(headers, "VIDEOGAP"),
        "duration": round(gap + last_beat * beat_dur, 2),
        "noteCount": len(notes),
        "goldenCount": sum(1 for k, _, _, _ in notes if k == "*"),
        "scoreValue": score_value,
        "minTone": min(tones),
        "maxTone": max(tones),
        "players": players or 1,
    }
    override = overrides.get(unicodedata.normalize("NFC", name))
    if override is not None:
        entry["gapOffset"] = override
    return entry, None


def write_manifest(out_path, songs):
    """Sorted, and atomically: the app may be fetching it at this moment."""
    songs.sort(key=lambda s: (s["artist"].lower(), s["title"].lower()))
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    tmp = out_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump({"version": MANIFEST_VERSION, "songs": songs}, fh, ensure_ascii=False, indent=1)
    os.replace(tmp, out_path)


def upsert_entry(out_path, entry):
    """Put one song's row into an existing manifest, leaving every other row
    exactly as it is: whatever else wrote to them (gapd clearing a gapOffset)
    stays written."""
    with open(out_path, encoding="utf-8") as fh:
        manifest = json.load(fh)
    if manifest.get("version") != MANIFEST_VERSION:
        raise ValueError(f"{out_path} is version {manifest.get('version')}, not {MANIFEST_VERSION}")
    songs = [s for s in manifest["songs"] if s.get("id") != entry["id"]]
    songs.append(entry)
    write_manifest(out_path, songs)


def main():
    root = os.path.abspath(os.path.expanduser(sys.argv[1] if len(sys.argv) > 1 else "~/songs"))
    out_path = sys.argv[2] if len(sys.argv) > 2 else "public/songs.json"
    overrides = load_overrides()
    songs, skipped = [], []

    # Without this the first thing a stranger runs — npm run dev — ends in a
    # traceback from os.listdir. There is nothing wrong except that they have
    # no library yet, and that is worth saying in a sentence.
    if not os.path.isdir(root):
        print(f"No song library at {root}.", file=sys.stderr)
        print("Point SONGS at a folder of UltraStar songs: SONGS=/path/to/songs npm run dev",
              file=sys.stderr)
        sys.exit(1)

    for name in sorted(os.listdir(root)):
        # Dot folders are work in progress (the song pipeline copies a song
        # in under a hidden name, then renames it), never songs.
        if name.startswith(".") or not os.path.isdir(os.path.join(root, name)):
            continue
        entry, why = scan_folder(root, name, overrides)
        if entry:
            songs.append(entry)
        else:
            skipped.append((name, why))

    write_manifest(out_path, songs)

    print(f"{len(songs)} songs -> {out_path}")
    print(f"  with video: {sum(1 for s in songs if s['video'])}")
    print(f"  with an instrumental: {sum(1 for s in songs if s['instrumental'])}")
    print(f"  duets (P2 ignored): {sum(1 for s in songs if s['players'] > 1)}")
    for name, why in skipped:
        print(f"  SKIPPED {name}: {why}")


if __name__ == "__main__":
    main()

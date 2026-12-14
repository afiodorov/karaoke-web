#!/bin/sh
# Build the app and push it, with the song library, to the server.
#
# Dry run by default. Add --go to actually transfer.
#
#   ./scripts/deploy.sh                    # show what would be sent
#   ./scripts/deploy.sh --go               # the app and the two services
#   ./scripts/deploy.sh --go --push-songs  # also songs only the Mac has
#   ./scripts/deploy.sh --go --push-songs --video   # ...with their videos
#   ./scripts/deploy.sh --go --pull-songs  # bring the server's new songs home
#   ./scripts/deploy.sh --go --pull-charts # bring the server's gap fixes home
#   ./scripts/deploy.sh --go --anyway      # ...even if main has moved past this commit
#
# ON THE SERVER ITSELF it works the same, without ssh: a machine that has
# $REMOTE/app on its own disk is the server, and the files are copied in place.
# HOST=local says so outright; HOST=somewhere-else overrides it. The song
# options are the Mac's and are refused there: the box has no second library.
#
# THE SERVER OWNS THE LIBRARY. Songs are added there, from the app (songd
# downloads them from USDB), and songs.json is built there from what is on the
# server's disk. So the app goes up without songs.json, the server rescans
# its own library after every deploy, and nothing the Mac has is sent unless
# asked for with --push-songs, which never replaces a file the server has.
#
# Nothing here reads $SONGS unless you ask it to. A deploy works on a machine
# with no song library at all: the build no longer scans one (that is
# `npm run songs`, for local dev), and the manifest that reaches the box is
# built on the box. The Mac's library is now just another copy.
#
# THE SERVER OWNS THE CHARTS. Gap corrections are made while singing, through
# the tuning keys and gapd, which edits the #GAP line on the box. So charts are
# pushed with --ignore-existing: a new song gets its chart, and a chart already
# there is never overwritten. Without that, every deploy would silently revert
# every correction anyone had made.
#
# Writing to the local library is OPT-IN, via --pull-charts, and only ever
# touches *.txt. $SONGS has no backup, so the Mac's charts are copied to
# $CHART_BACKUPS first. Everything else here only ever reads from $SONGS.
set -e
cd "$(dirname "$0")/.."

REMOTE="${REMOTE:-/srv/sing}"
# Unset, and the library's home is on this disk: this is the server.
if [ -z "${HOST:-}" ] && [ -d "$REMOTE/app" ]; then HOST=local; fi
HOST="${HOST:-linuxbox}"
if [ "$HOST" = local ]; then
  DEST="$REMOTE"
  remote() { sh -c "$1"; }
else
  DEST="$HOST:$REMOTE"
  remote() { ssh "$HOST" "$1"; }
fi
SONGS="${SONGS:-$HOME/songs}"
CHART_BACKUPS="${CHART_BACKUPS:-$HOME/songs-chart-backups}"

DRY="--dry-run"
VIDEO="--exclude=*.mp4 --exclude=*.webm --exclude=*.avi"
PULL=""
PUSH_SONGS=""
PULL_SONGS=""
ANYWAY=""
for arg in "$@"; do
  case "$arg" in
    --go) DRY="" ;;
    --video) VIDEO="" ;;
    --pull-charts) PULL="yes" ;;
    --push-songs) PUSH_SONGS="yes" ;;
    --pull-songs) PULL_SONGS="yes" ;;
    --anyway) ANYWAY="yes" ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done
[ -n "$DRY" ] && echo "== DRY RUN (add --go to transfer) =="
if [ "$HOST" = local ]; then
  echo "== on the server itself: copying into $REMOTE, no ssh =="
  if [ -n "$PUSH_SONGS$PULL_SONGS$PULL" ]; then
    echo "--push-songs, --pull-songs and --pull-charts move songs between the Mac" >&2
    echo "and the server, and this is the server. Run them from the Mac." >&2
    exit 2
  fi
fi

# Two people deploy this box from two machines. Deploying a commit that main
# has already moved past replaces their work with an older build, which is
# exactly the kind of quiet conflict this script is meant not to have. Only a
# commit strictly behind the remote is refused; anything else goes.
if [ -z "$DRY" ] && [ -z "$ANYWAY" ] && git rev-parse --git-dir >/dev/null 2>&1; then
  git fetch --quiet origin main 2>/dev/null || true
  if git merge-base --is-ancestor HEAD origin/main 2>/dev/null \
     && ! git merge-base --is-ancestor origin/main HEAD 2>/dev/null; then
    echo "Refusing: HEAD is behind origin/main, so this would deploy an older build." >&2
    echo "  here:   $(git log --oneline -1 HEAD)" >&2
    echo "  origin: $(git log --oneline -1 origin/main)" >&2
    echo "Pull first, or pass --anyway if you really mean this build." >&2
    exit 1
  fi
fi

# Type-checks and builds into dist/. No song library involved: public/songs.json
# is a local-dev file now, and it is excluded from the transfer below whether
# it happens to exist or not.
npm run build

remote "mkdir -p $REMOTE/app $REMOTE/songs $REMOTE/gapd $REMOTE/roomd $REMOTE/songd $REMOTE/songd-state $REMOTE/chart-backups"
# The gap service. Two files, standard library only; the container mounts this
# directory and runs gapd.py, so a deploy is how the service gets updated.
rsync -av $DRY scripts/gapd.py scripts/fix_gap.py "$DEST/gapd/"

# Rooms, where phones add songs to the TV's queue: one file, standard library
# only, the same way. The container needs a restart to pick it up:
#   docker compose restart roomd
rsync -av $DRY scripts/roomd.py "$DEST/roomd/"

# The song downloader, the same way: its container holds only the runtime
# (deploy/songd/Dockerfile), and runs the code in this directory. The scanner
# and the overrides are here too, for the rescan below.
rsync -av $DRY scripts/songd.py scripts/usdb.py scripts/timing.py \
  scripts/make_instrumentals.py scripts/scan_songs.py scripts/fix_gap.py \
  scripts/gapd.py song-overrides.json "$DEST/songd/"
# Songs only the Mac has: opt-in, and never replacing anything the server
# has. rsync filter rules are first-match-wins, so the video excludes have to
# come before the includes that would otherwise match the same files.
if [ -n "$PUSH_SONGS" ]; then
  echo
  echo "== songs the server does not have (never replacing what it has) =="
  rsync -av $DRY --ignore-existing $VIDEO \
    --exclude='.*' \
    --include='*/' --include='*.txt' \
    --include='*.mp3' --include='*.m4a' --include='*.ogg' \
    --include='*.jpg' --include='*.jpeg' --include='*.png' \
    --include='*.mp4' --include='*.webm' \
    --exclude='*' \
    "$SONGS/" "$DEST/songs/"
fi

# The app, last of the uploads and immediately before the rescan.
#
# The order matters: a new build and an old songs.json do not go together —
# the app checks the manifest version and shows an error instead of a song
# list when they disagree. Sending the app first and pushing songs afterwards
# left the box in that state for the length of a multi-gigabyte transfer.
# Now the gap between the new app and its matching manifest is one rescan.
#
# Not songs.json: that is the server's, rebuilt from its own library below.
# An excluded file is also safe from --delete.
echo
echo "== the app =="
rsync -av --delete $DRY --exclude=songs.json dist/ "$DEST/app/"

# The served song list, from what is on the server's disk. The scanner writes
# through a temporary file and renames, so a browser fetching it at this
# moment gets one manifest or the other, never half of one.
echo
echo "== songs.json, rebuilt on the server =="
if [ -n "$DRY" ]; then
  echo "(dry run: would rescan $REMOTE/songs into $REMOTE/app/songs.json)"
elif ! remote "SONG_OVERRIDES=$REMOTE/songd/song-overrides.json python3 -I $REMOTE/songd/scan_songs.py $REMOTE/songs $REMOTE/app/songs.json"; then
  echo >&2
  echo "The rescan failed, and the app that is now live expects a manifest it" >&2
  echo "has not got: the song list will show a version error until this runs." >&2
  echo "Fix it and rerun the deploy, or on the box:" >&2
  echo "  python3 -I $REMOTE/songd/scan_songs.py $REMOTE/songs $REMOTE/app/songs.json" >&2
  exit 1
fi

# The server's new songs, home. Adds files the Mac lacks and replaces none.
if [ -n "$PULL_SONGS" ]; then
  echo
  echo "== songs the Mac does not have, from the server =="
  rsync -av $DRY --ignore-existing $VIDEO --exclude='.*' \
    "$DEST/songs/" "$SONGS/"
fi

# Bringing corrections home, so UltraStar on the desktop plays them in time
# too. Opt-in, because this is the only thing here that writes to the library.
if [ -n "$PULL" ]; then
  echo
  echo "== pulling charts back from the server =="
  if [ -n "$DRY" ]; then
    rsync -av --dry-run --include='*/' --include='*.txt' --exclude='*' \
      "$DEST/songs/" "$SONGS/"
  else
    stamp=$(date +%Y%m%d-%H%M%S)
    dest="$CHART_BACKUPS/$stamp"
    mkdir -p "$dest"
    # Every local chart, before anything overwrites one.
    rsync -a --include='*/' --include='*.txt' --exclude='*' "$SONGS/" "$dest/"
    echo "local charts backed up to $dest"
    rsync -av --include='*/' --include='*.txt' --exclude='*' \
      "$DEST/songs/" "$SONGS/"
  fi
fi

echo
echo "Done. On the server, serve $REMOTE/app at / and $REMOTE/songs at /songs/."
echo "A change to deploy/songd/Dockerfile needs a rebuild there: docker compose up -d --build songd"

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
#
# THE SERVER OWNS THE LIBRARY. Songs are added there, from the app (songd
# downloads them from USDB), and songs.json is built there from what is on the
# server's disk. So the app goes up without songs.json, the server rescans
# its own library after every deploy, and nothing the Mac has is sent unless
# asked for with --push-songs, which never replaces a file the server has.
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

HOST="${HOST:-linuxbox}"
REMOTE="${REMOTE:-/srv/sing}"
SONGS="${SONGS:-$HOME/songs}"
CHART_BACKUPS="${CHART_BACKUPS:-$HOME/songs-chart-backups}"

DRY="--dry-run"
VIDEO="--exclude=*.mp4 --exclude=*.webm --exclude=*.avi"
PULL=""
PUSH_SONGS=""
PULL_SONGS=""
for arg in "$@"; do
  case "$arg" in
    --go) DRY="" ;;
    --video) VIDEO="" ;;
    --pull-charts) PULL="yes" ;;
    --push-songs) PUSH_SONGS="yes" ;;
    --pull-songs) PULL_SONGS="yes" ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done
[ -n "$DRY" ] && echo "== DRY RUN (add --go to transfer) =="

# Regenerates public/songs.json, type-checks, and builds into dist/.
SONGS="$SONGS" npm run build

ssh "$HOST" "mkdir -p $REMOTE/app $REMOTE/songs $REMOTE/gapd $REMOTE/songd $REMOTE/songd-state $REMOTE/chart-backups"
# Not songs.json: that is the server's, rebuilt from its own library below.
# An excluded file is also safe from --delete.
rsync -av --delete $DRY --exclude=songs.json dist/ "$HOST:$REMOTE/app/"

# The gap service. Two files, standard library only; the container mounts this
# directory and runs gapd.py, so a deploy is how the service gets updated.
rsync -av $DRY scripts/gapd.py scripts/fix_gap.py "$HOST:$REMOTE/gapd/"

# The song downloader, the same way: its container holds only the runtime
# (deploy/songd/Dockerfile), and runs the code in this directory. The scanner
# and the overrides are here too, for the rescan below.
rsync -av $DRY scripts/songd.py scripts/usdb.py scripts/timing.py \
  scripts/make_instrumentals.py scripts/scan_songs.py scripts/fix_gap.py \
  scripts/gapd.py song-overrides.json "$HOST:$REMOTE/songd/"
# Songs only the Mac has: opt-in, and never replacing anything the server
# has. rsync filter rules are first-match-wins, so the video excludes have to
# come before the includes that would otherwise match the same files.
if [ -n "$PUSH_SONGS" ]; then
  echo
  echo "== songs the server does not have (never replacing what it has) =="
  rsync -av $DRY --ignore-existing $VIDEO \
    --include='*/' --include='*.txt' \
    --include='*.mp3' --include='*.m4a' --include='*.ogg' \
    --include='*.jpg' --include='*.jpeg' --include='*.png' \
    --include='*.mp4' --include='*.webm' \
    --exclude='*' \
    "$SONGS/" "$HOST:$REMOTE/songs/"
fi

# The served song list, from what is on the server's disk.
echo
echo "== songs.json, rebuilt on the server =="
if [ -n "$DRY" ]; then
  echo "(dry run: would rescan $REMOTE/songs into $REMOTE/app/songs.json)"
else
  ssh "$HOST" "SONG_OVERRIDES=$REMOTE/songd/song-overrides.json python3 -I $REMOTE/songd/scan_songs.py $REMOTE/songs $REMOTE/app/songs.json"
fi

# The server's new songs, home. Adds files the Mac lacks and replaces none.
if [ -n "$PULL_SONGS" ]; then
  echo
  echo "== songs the Mac does not have, from the server =="
  rsync -av $DRY --ignore-existing $VIDEO --exclude='.*' \
    "$HOST:$REMOTE/songs/" "$SONGS/"
fi

# Bringing corrections home, so UltraStar on the desktop plays them in time
# too. Opt-in, because this is the only thing here that writes to the library.
if [ -n "$PULL" ]; then
  echo
  echo "== pulling charts back from the server =="
  if [ -n "$DRY" ]; then
    rsync -av --dry-run --include='*/' --include='*.txt' --exclude='*' \
      "$HOST:$REMOTE/songs/" "$SONGS/"
  else
    stamp=$(date +%Y%m%d-%H%M%S)
    dest="$CHART_BACKUPS/$stamp"
    mkdir -p "$dest"
    # Every local chart, before anything overwrites one.
    rsync -a --include='*/' --include='*.txt' --exclude='*' "$SONGS/" "$dest/"
    echo "local charts backed up to $dest"
    rsync -av --include='*/' --include='*.txt' --exclude='*' \
      "$HOST:$REMOTE/songs/" "$SONGS/"
  fi
fi

echo
echo "Done. On the server, serve $REMOTE/app at / and $REMOTE/songs at /songs/."
echo "A change to deploy/songd/Dockerfile needs a rebuild there: docker compose up -d --build songd"

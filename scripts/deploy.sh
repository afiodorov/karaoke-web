#!/bin/sh
# Build the app and push it, with the song library, to the server.
#
# Dry run by default. Add --go to actually transfer.
#
#   ./scripts/deploy.sh                    # show what would be sent (audio + art)
#   ./scripts/deploy.sh --go               # send audio + art  (~700 MB)
#   ./scripts/deploy.sh --go --video       # send videos too   (~7.3 GB)
#   ./scripts/deploy.sh --go --pull-charts # bring the server's gap fixes home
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
for arg in "$@"; do
  case "$arg" in
    --go) DRY="" ;;
    --video) VIDEO="" ;;
    --pull-charts) PULL="yes" ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done
[ -n "$DRY" ] && echo "== DRY RUN (add --go to transfer) =="

# Regenerates public/songs.json, type-checks, and builds into dist/.
SONGS="$SONGS" npm run build

ssh "$HOST" "mkdir -p $REMOTE/app $REMOTE/songs $REMOTE/gapd $REMOTE/chart-backups"
rsync -av --delete $DRY dist/ "$HOST:$REMOTE/app/"

# The gap service. Two files, standard library only; the container mounts this
# directory and runs gapd.py, so a deploy is how the service gets updated.
rsync -av $DRY scripts/gapd.py scripts/fix_gap.py "$HOST:$REMOTE/gapd/"
# rsync filter rules are first-match-wins, so the video excludes have to come
# before the includes that would otherwise match the same files.
# Charts first, and only the ones the server has never seen. --ignore-existing
# is what makes the server's own corrections survive a deploy.
echo
echo "== charts (new songs only; the server owns the rest) =="
rsync -av $DRY --ignore-existing \
  --include='*/' --include='*.txt' --exclude='*' \
  "$SONGS/" "$HOST:$REMOTE/songs/"

# Then the media, which the Mac does own. No *.txt here: handled above.
echo
echo "== audio, art and video =="
rsync -av $DRY $VIDEO \
  --include='*/' \
  --include='*.mp3' --include='*.m4a' --include='*.ogg' \
  --include='*.jpg' --include='*.jpeg' --include='*.png' \
  --include='*.mp4' --include='*.webm' \
  --exclude='*' \
  "$SONGS/" "$HOST:$REMOTE/songs/"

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

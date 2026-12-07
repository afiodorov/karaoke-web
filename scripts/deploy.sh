#!/bin/sh
# Build the app and push it, with the song library, to the server.
#
# READ-ONLY on the local library: rsync only reads from $SONGS.
# Dry run by default. Add --go to actually transfer.
#
#   ./scripts/deploy.sh              # show what would be sent (audio + art)
#   ./scripts/deploy.sh --go         # send audio + art  (~700 MB)
#   ./scripts/deploy.sh --go --video # send videos too   (~7.3 GB)
set -e
cd "$(dirname "$0")/.."

HOST="${HOST:-linuxbox}"
REMOTE="${REMOTE:-/srv/sing}"
SONGS="${SONGS:-$HOME/songs}"

DRY="--dry-run"
VIDEO="--exclude=*.mp4 --exclude=*.webm --exclude=*.avi"
for arg in "$@"; do
  case "$arg" in
    --go) DRY="" ;;
    --video) VIDEO="" ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done
[ -n "$DRY" ] && echo "== DRY RUN (add --go to transfer) =="

# Regenerates public/songs.json, type-checks, and builds into dist/.
SONGS="$SONGS" npm run build

ssh "$HOST" "mkdir -p $REMOTE/app $REMOTE/songs"
rsync -av --delete $DRY dist/ "$HOST:$REMOTE/app/"
# rsync filter rules are first-match-wins, so the video excludes have to come
# before the includes that would otherwise match the same files.
rsync -av $DRY $VIDEO \
  --include='*/' \
  --include='*.txt' --include='*.mp3' --include='*.m4a' --include='*.ogg' \
  --include='*.jpg' --include='*.jpeg' --include='*.png' \
  --include='*.mp4' --include='*.webm' \
  --exclude='*' \
  "$SONGS/" "$HOST:$REMOTE/songs/"

echo
echo "Done. On the server, serve $REMOTE/app at / and $REMOTE/songs at /songs/."

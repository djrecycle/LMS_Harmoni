#!/usr/bin/env bash
# Back up the VPS before a deploy: a database dump and a copy of the code folder,
# plus a copy of the dump on this laptop. Keeps the newest $KEEP backups of each.
#
#   ./backup.sh
#
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

# Server details live in .deploy.env (not in git). Copy .deploy.env.example to start.
[ -f .deploy.env ] && source .deploy.env
VPS_HOST="${VPS_HOST:?Set VPS_HOST in .deploy.env (e.g. root@203.0.113.10)}"
REMOTE_DIR="${REMOTE_DIR:-/opt/harmoni}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519}"
# Non-root login (e.g. ubuntu@host): set REMOTE_SUDO=sudo and REMOTE_STATE=/home/ubuntu in .deploy.env.
REMOTE_STATE="${REMOTE_STATE:-/root}"
REMOTE_SUDO="${REMOTE_SUDO:-}"
LOCAL_DIR="${LOCAL_DIR:-$HOME/harmoni-backups}"
KEEP="${KEEP:-5}"

SSH=(ssh -i "$SSH_KEY")
TGL="$(date +%F-%H%M)"
DUMP="$REMOTE_STATE/harmoni-db-$TGL.sql.gz"

echo "==> Backing up on $VPS_HOST ($TGL)"
"${SSH[@]}" "$VPS_HOST" bash -s -- "$REMOTE_DIR" "$TGL" "$DUMP" "$KEEP" "$REMOTE_STATE" "${REMOTE_SUDO:-nosudo}" <<'REMOTE'
set -euo pipefail
REMOTE_DIR="$1"; TGL="$2"; DUMP="$3"; KEEP="$4"; STATE="$5"; SUDO_WORD="$6"
if [ "$SUDO_WORD" = nosudo ]; then SU=""; else SU="$SUDO_WORD "; fi
cd "$REMOTE_DIR"

echo "--> Database dump: $DUMP"
# </dev/null: this script is read by bash from stdin, and `docker compose exec` would swallow the rest of it
# (the size check, code copy and cleanup below never ran before this fix).
${SU}docker compose --env-file .env.docker exec -T db pg_dump -U harmoni harmoni < /dev/null | gzip > "$DUMP"
# An empty dump still gzips to ~20 bytes; anything under 1 KB means pg_dump produced nothing.
SIZE=$(stat -c %s "$DUMP")
if [ "$SIZE" -lt 1024 ]; then
  echo "!! Dump is only $SIZE bytes — something went wrong. Removing it." >&2
  rm -f "$DUMP"
  exit 1
fi
ls -lh "$DUMP"

echo "--> Code copy: $REMOTE_DIR.bak-$TGL"
${SU}cp -a "$REMOTE_DIR" "$REMOTE_DIR.bak-$TGL"

echo "--> Keeping the newest $KEEP of each"
ls -1t "$STATE"/harmoni-db-*.sql.gz | tail -n +$((KEEP + 1)) | xargs -r rm -f
ls -1dt "$REMOTE_DIR".bak-* | tail -n +$((KEEP + 1)) | xargs -r ${SU}rm -rf
REMOTE

echo "==> Downloading the dump to $LOCAL_DIR"
mkdir -p "$LOCAL_DIR"
scp -i "$SSH_KEY" -q "$VPS_HOST:$DUMP" "$LOCAL_DIR/"
ls -1t "$LOCAL_DIR"/harmoni-db-*.sql.gz | tail -n +$((KEEP + 1)) | xargs -r rm -f
ls -lh "$LOCAL_DIR/$(basename "$DUMP")"

echo "==> Backup done: $TGL"

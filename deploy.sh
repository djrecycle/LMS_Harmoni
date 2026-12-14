#!/usr/bin/env bash
# Sync this project to the VPS and rebuild the running stack.
#
#   ./deploy.sh
#
# The rebuild runs detached on the VPS (log: $REMOTE_STATE/deploy.log), so a dropped SSH connection
# doesn't stop it: this script just reconnects and keeps following the log until it finishes.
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

LOG="$REMOTE_STATE/deploy.log"
PIDFILE="$REMOTE_STATE/deploy.pid"
EXITFILE="$REMOTE_STATE/deploy.exit"
COMPOSE="${REMOTE_SUDO:+$REMOTE_SUDO }docker compose --env-file .env.docker --profile proxy"

SSH_OPTS=(-i "$SSH_KEY" -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o ConnectTimeout=15)
SSH=(ssh "${SSH_OPTS[@]}")

# Only deploy committed code, so every live version can be found in git history.
if ! git rev-parse --git-dir >/dev/null 2>&1; then
  echo "!! This folder is not a git repository — deploy cancelled." >&2
  exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
  echo "!! There are uncommitted changes — commit them first, then deploy again:" >&2
  git status --short >&2
  exit 1
fi
COMMIT="$(git rev-parse HEAD)"
echo "==> Deploying commit $(git log -1 --format='%h %s' "$COMMIT")"

echo "==> Syncing files to $VPS_HOST:$REMOTE_DIR"
for attempt in 1 2 3; do
  rsync -az --delete --timeout=60 \
    --exclude 'node_modules' \
    --exclude '.next' \
    --exclude 'data' \
    --exclude 'uploads' \
    --exclude 'tsconfig.tsbuildinfo' \
    --exclude '.env.local' \
    --exclude '.env.docker' \
    --exclude '.deploy.env' \
    --exclude '.git' \
    -e "ssh ${SSH_OPTS[*]}" \
    ./ "$VPS_HOST:$REMOTE_DIR/" && break
  [ "$attempt" -eq 3 ] && { echo "!! Sync failed 3 times — nothing was rebuilt." >&2; exit 1; }
  echo "!! Sync interrupted, retrying in 10s ($attempt/3)…"
  sleep 10
done

echo "==> Starting the rebuild on the VPS (detached)"
# Only single-word arguments here: ssh joins them into one command line, so anything with spaces would split.
"${SSH[@]}" "$VPS_HOST" bash -s -- "$REMOTE_DIR" "$LOG" "$PIDFILE" "$EXITFILE" "${REMOTE_SUDO:-nosudo}" <<'REMOTE'
set -euo pipefail
REMOTE_DIR="$1"; LOG="$2"; PIDFILE="$3"; EXITFILE="$4"; SUDO_WORD="$5"
if [ "$SUDO_WORD" = nosudo ]; then COMPOSE="docker compose"; else COMPOSE="$SUDO_WORD docker compose"; fi
COMPOSE="$COMPOSE --env-file .env.docker --profile proxy"
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "!! Another deploy is still running (pid $(cat "$PIDFILE")). Follow it with: tail -f $LOG" >&2
  exit 1
fi
rm -f "$EXITFILE"
cd "$REMOTE_DIR"
nohup setsid sh -c "echo \$\$ > $PIDFILE; $COMPOSE up -d --build; echo \$? > $EXITFILE" > "$LOG" 2>&1 < /dev/null &
# Wait for the pid file so the follow step below has something to watch.
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$PIDFILE" ] && exit 0; sleep 0.5; done
echo "!! The rebuild didn't start — see $LOG" >&2
exit 1
REMOTE

echo "==> Following $LOG (safe to lose the connection — it reconnects)"
SHOWN="$(mktemp)"
trap 'rm -f "$SHOWN"' EXIT
for attempt in $(seq 1 60); do
  # tail --pid stops by itself once the rebuild process exits; resume after the lines already shown.
  seen=$(wc -l < "$SHOWN")
  if "${SSH[@]}" "$VPS_HOST" "tail -n +$((seen + 1)) -f --pid=\$(cat $PIDFILE) $LOG" | tee -a "$SHOWN"; then
    if "${SSH[@]}" "$VPS_HOST" "test -f $EXITFILE"; then break; fi
  fi
  echo "!! Connection lost — the rebuild keeps running on the VPS. Reconnecting in 10s ($attempt/60)…"
  sleep 10
done

code=$("${SSH[@]}" "$VPS_HOST" "cat $EXITFILE 2>/dev/null || echo unknown")
if [ "$code" != "0" ]; then
  echo "!! Rebuild did not finish cleanly (exit: $code). The old container keeps running. Full log: ssh $VPS_HOST tail -n 100 $LOG" >&2
  exit 1
fi

# Mark the commit that is now live.
TAG="deploy-$(date +%F-%H%M)"
git tag "$TAG" "$COMMIT"
echo "==> Tagged the live commit as $TAG"

echo "==> Done. Status:"
"${SSH[@]}" "$VPS_HOST" "cd $REMOTE_DIR && $COMPOSE ps"

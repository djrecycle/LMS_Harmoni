#!/usr/bin/env bash
# Tarik backup harian LMS Harmoni dari server ke laptop (database + uploads).
#
#   ./scripts/pull-backups-lms.sh            # tarik sekarang
#   ./scripts/pull-backups-lms.sh --install  # pasang timer systemd user: tiap hari 08.00, menyusul kalau laptop mati
#
# Server membuat backup 02.30 WIB (/etc/cron.d/harmoni-lms-backup) ke /var/backups/harmoni-lms.
# Hanya file baru yang diunduh (rsync). Di laptop disimpan $KEEP_DAYS hari, lebih lama dari server.
# Tujuan sama dengan penarikan lama (~/harmoni-backups/harian/harmoni-lms), jadi riwayat tetap utuh.
# Peringatan muncul di log (dan status keluar 1) kalau dump terbaru lebih tua dari 2 hari.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
SELF="$PWD/scripts/pull-backups-lms.sh"

if [ "${1:-}" = "--install" ]; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/harmoni-lms-pull.service" <<EOF
[Unit]
Description=Tarik backup LMS Harmoni dari server ke laptop
After=network-online.target

[Service]
Type=oneshot
ExecStart=$SELF
EOF
  cat > "$UNIT_DIR/harmoni-lms-pull.timer" <<EOF
[Unit]
Description=Tarik backup LMS Harmoni setiap hari

[Timer]
OnCalendar=*-*-* 08:00
Persistent=true
RandomizedDelaySec=10min

[Install]
WantedBy=timers.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now harmoni-lms-pull.timer
  systemctl --user list-timers harmoni-lms-pull.timer --no-pager
  exit 0
fi

SERVER="${SERVER:-ubuntu@43.173.28.195}"
REMOTE="${REMOTE:-/var/backups/harmoni-lms}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519}"
DEST="${DEST:-$HOME/harmoni-backups/harian}/harmoni-lms"
KEEP_DAYS="${KEEP_DAYS:-60}"
SSH="ssh -i $SSH_KEY -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15"

mkdir -p "$DEST"
exec > >(tee -a "$DEST/../pull-lms.log") 2>&1
echo "==> $(date '+%F %T') menarik backup dari $SERVER"

# -t menyimpan waktu file dari server, dipakai untuk retensi dan pengecekan umur di bawah.
if ! rsync -rt --timeout=300 -e "$SSH" --include='harmoni-lms-*.gz' --include='backup.log' --exclude='*' \
  "$SERVER:$REMOTE/" "$DEST/"; then
  echo "!! gagal menarik dari $SERVER:$REMOTE"
  exit 1
fi
find "$DEST" -name 'harmoni-lms-*.gz' -mtime +"$KEEP_DAYS" -delete

status=0
newest=$(ls -1t "$DEST"/harmoni-lms-db-*.sql.gz 2>/dev/null | head -1 || true)
newest_up=$(ls -1t "$DEST"/harmoni-lms-uploads-*.tar.gz 2>/dev/null | head -1 || true)
for f in "$newest" "$newest_up"; do
  if [ -z "$f" ]; then
    echo "!! belum ada file backup (db atau uploads)"; status=1
  elif [ -n "$(find "$f" -mmin +$((48 * 60)))" ]; then
    echo "!! backup terbaru lebih tua dari 2 hari ($(basename "$f")). Cek cron backup di server."; status=1
  else
    echo "--> terbaru $(basename "$f") ($(du -h "$f" | cut -f1))"
  fi
done
echo "--> $(ls -1 "$DEST"/harmoni-lms-*.gz | wc -l) file di laptop"
echo "==> Selesai (status $status)"
exit "$status"

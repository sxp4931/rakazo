#!/usr/bin/env bash
# Rakazo laptop backup: plain pg_dump + data/ archive (no Docker involved).
# Installed as /usr/local/sbin/rakazo-backup-laptop. Run nightly by
# rakazo-backup-laptop.timer and before each source update.
#
# Whatever it prints on failure is shown to the deployment owner in Settings.
set -euo pipefail

BACKUP_ROOT=${RAKAZO_BACKUP_ROOT:-/var/backups/rakazo}
APP_DIR=${RAKAZO_APP_DIR:-/opt/rakazo}
DATABASE=${RAKAZO_BACKUP_DATABASE:-rakazo}
KEEP_DAYS=7
KEEP_SNAPSHOTS=14

fail() {
  echo "backup failed: $*" >&2
  exit 1
}

umask 077
mkdir -p "$BACKUP_ROOT" || fail "cannot create $BACKUP_ROOT"
# A snapshot appears under its final name only once it is complete.
PARTIAL=$(mktemp -d "$BACKUP_ROOT/.partial-XXXXXX") || fail "cannot write to $BACKUP_ROOT (disk full?)"
trap 'rm -rf "$PARTIAL"' EXIT

runuser -u postgres -- pg_dump --format=custom "$DATABASE" >"$PARTIAL/rakazo.pg_dump" ||
  fail "pg_dump of database $DATABASE failed"
pg_restore --list "$PARTIAL/rakazo.pg_dump" >/dev/null || fail "the database dump is unreadable"

if [[ -d $APP_DIR/data ]]; then
  # The app keeps running, so files can change or vanish while they are read. GNU tar
  # exits 1 for that and 2 or higher for a real failure.
  status=0
  tar --warning=no-file-changed --warning=no-file-removed --ignore-failed-read \
    -czf "$PARTIAL/homes.tgz" -C "$APP_DIR" data || status=$?
  ((status <= 1)) || fail "archiving $APP_DIR/data failed (tar exit $status; disk full?)"
else
  tar -czf "$PARTIAL/homes.tgz" --files-from /dev/null
fi
gzip -t "$PARTIAL/homes.tgz" || fail "the data archive is corrupt"

OUT="$BACKUP_ROOT/${1:-$(date +%Y%m%d-%H%M%S)}"
[[ -e $OUT ]] && OUT="$OUT-$$"
mv "$PARTIAL" "$OUT"
trap - EXIT

# Seven days of local snapshots, and never more than KEEP_SNAPSHOTS: each update adds one.
find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -mtime +"$KEEP_DAYS" -exec rm -rf {} +
find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*' | sort -r |
  tail -n +$((KEEP_SNAPSHOTS + 1)) | while IFS= read -r stale; do rm -rf "$stale"; done
echo "Backup written to $OUT"

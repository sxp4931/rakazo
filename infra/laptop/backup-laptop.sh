#!/usr/bin/env bash
# Rakazo backup for a server without a Compose deployment: pg_dump, plus data/ unless
# --database-only. Installed as /usr/local/sbin/rakazo-backup-laptop. Host control runs it
# with --database-only before each source update, which changes code and the database but
# never data/. The nightly timer, where enabled, runs it in full.
#
# Whatever it prints on failure is shown to the deployment owner in Settings.
set -euo pipefail

BACKUP_ROOT=${RAKAZO_BACKUP_ROOT:-/var/backups/rakazo}
APP_DIR=${RAKAZO_APP_DIR:-/opt/rakazo}
DATABASE=${RAKAZO_BACKUP_DATABASE:-rakazo}
KEEP_DAYS=7
KEEP_SNAPSHOTS=14
# Archives of data/ can be many gigabytes each.
KEEP_FULL_SNAPSHOTS=2

fail() {
  echo "backup failed: $*" >&2
  exit 1
}

with_data=1
if [[ ${1:-} == "--database-only" ]]; then
  with_data=0
  shift
fi

umask 077
mkdir -p "$BACKUP_ROOT" || fail "cannot create $BACKUP_ROOT"
# A snapshot appears under its final name only once it is complete.
PARTIAL=$(mktemp -d "$BACKUP_ROOT/.partial-XXXXXX") || fail "cannot write to $BACKUP_ROOT (disk full?)"
trap 'rm -rf "$PARTIAL"' EXIT

runuser -u postgres -- pg_dump --format=custom "$DATABASE" >"$PARTIAL/rakazo.pg_dump" ||
  fail "pg_dump of database $DATABASE failed"
pg_restore --list "$PARTIAL/rakazo.pg_dump" >/dev/null || fail "the database dump is unreadable"

if ((with_data)); then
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
fi

OUT="$BACKUP_ROOT/${1:-$(date +%Y%m%d-%H%M%S)}"
[[ -e $OUT ]] && OUT="$OUT-$$"
mv "$PARTIAL" "$OUT"
trap - EXIT

# Only snapshots this script named are ever removed. Anything else in the folder, such as a
# backup made by hand, is left alone.
own_snapshots() {
  find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d |
    grep -E '/[0-9]{8}-[0-9]{6}(-[0-9]+)?$' | sort -r || true
}
total=0
full=0
oldest=$(date -d "-$KEEP_DAYS days" +%Y%m%d 2>/dev/null || date -v "-${KEEP_DAYS}d" +%Y%m%d)
while IFS= read -r snapshot; do
  [[ -n $snapshot ]] || continue
  total=$((total + 1))
  name=${snapshot##*/}
  remove=0
  ((total > KEEP_SNAPSHOTS)) && remove=1
  if [[ -e $snapshot/homes.tgz ]]; then
    full=$((full + 1))
    ((full > KEEP_FULL_SNAPSHOTS)) && remove=1
  fi
  # The newest one stays however old it is.
  [[ ${name:0:8} < $oldest ]] && ((total > 1)) && remove=1
  ((remove)) && rm -rf "$snapshot"
done <<<"$(own_snapshots)"
echo "Backup written to $OUT"

#!/usr/bin/env bash
# Installs the parts of the source updater that run as root, then checks that an
# update can work on this server. Safe to run again.
#
# Updates from Settings never replace these root-owned files, so run this after
# a change to infra/laptop, infra/systemd or host-control.mjs. It shows what would
# change and asks before installing (--yes skips the question):
#   sudo /opt/rakazo/infra/laptop/repair-updater.sh
set -euo pipefail

APP_DIR=${RAKAZO_APP_DIR:-/opt/rakazo}
SERVICE_USER=rakazo

if [[ $EUID -ne 0 ]]; then
  exec sudo "$0" "$@"
fi

problems=0
ok() { echo "  ok    $*"; }
bad() {
  echo "  FAIL  $*"
  problems=$((problems + 1))
}
as_service() { sudo -u "$SERVICE_USER" -H "$@"; }

# These files run as root but live in a checkout the service user can write, so show
# what would change and ask before installing any of it.
sources=(
  infra/laptop/backup-laptop.sh:/usr/local/sbin/rakazo-backup-laptop:0755
  infra/updater/src/host-control.mjs:/usr/local/lib/rakazo/host-control.mjs:0444
  infra/systemd/rakazo-host-control.service:/etc/systemd/system/rakazo-host-control.service:0644
  infra/systemd/rakazo-source-updater.service:/etc/systemd/system/rakazo-source-updater.service:0644
)
# The app's own services are often adjusted per server, so they are only added if missing.
for name in api worker web; do
  unit=rakazo-$name.service
  [[ -e /etc/systemd/system/$unit ]] ||
    sources+=("infra/systemd/$unit:/etc/systemd/system/$unit:0644")
done
# Laptop installs also carry these helpers.
for helper in update-rakazo.sh:rakazo-update rakazo-set-origin.sh:rakazo-set-origin; do
  if [[ -e /usr/local/sbin/${helper#*:} ]]; then
    sources+=("infra/laptop/${helper%:*}:/usr/local/sbin/${helper#*:}:0755")
  fi
done

staged=$(mktemp -d)
trap 'rm -rf "$staged"' EXIT
changed=()
for entry in "${sources[@]}"; do
  IFS=: read -r source target _ <<<"$entry"
  # Install exactly the bytes shown below, even if the checkout changes meanwhile.
  install -m 0600 "$APP_DIR/$source" "$staged/${target##*/}"
  cmp -s "$staged/${target##*/}" "$target" 2>/dev/null || changed+=("$entry")
done
if ((${#changed[@]} > 0)); then
  for entry in "${changed[@]}"; do
    IFS=: read -r source target _ <<<"$entry"
    echo "----- $source -> $target"
    if [[ -f $target ]]; then
      diff -u "$target" "$staged/${target##*/}" || true
    else
      cat "$staged/${target##*/}"
    fi
  done
  if [[ ${1:-} != "--yes" ]]; then
    read -r -p "Install these ${#changed[@]} files, which run as root? [y/N] " answer
    [[ $answer == [yY] ]] || {
      echo "nothing installed"
      exit 1
    }
  fi
fi

echo "==> installing the backup script, host control and service units"
install -d -m 0755 /usr/local/lib/rakazo
for entry in ${changed[@]+"${changed[@]}"}; do
  IFS=: read -r _ target mode <<<"$entry"
  install -o root -g root -m "$mode" "$staged/${target##*/}" "$target"
done
install -d -m 0700 -o root -g root /var/backups/rakazo
install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" /var/lib/rakazo/source-update-backups
systemctl daemon-reload
systemctl enable rakazo-host-control.service rakazo-source-updater.service >/dev/null 2>&1
systemctl restart rakazo-host-control.service rakazo-source-updater.service \
  rakazo-api.service rakazo-worker.service rakazo-web.service
systemctl try-restart rakazo-supervisor.service 2>/dev/null || true

echo "==> checking this server"
wanted_pnpm=$(sed -n 's/.*"packageManager": "pnpm@\([^"+]*\).*/\1/p' "$APP_DIR/package.json")
node_version=$(node --version 2>/dev/null || echo missing)
node_major=${node_version#v}
node_major=${node_major%%.*}
if [[ $node_major =~ ^[0-9]+$ ]] && ((node_major >= 24)); then
  ok "Node $node_version"
else
  bad "Node $node_version is too old. Rakazo needs Node 24: https://github.com/nodesource/distributions"
fi
if pnpm_version=$(cd "$APP_DIR" && as_service env PNPM_HOME="$APP_DIR/.pnpm" CI=true pnpm --version 2>&1); then
  ok "pnpm $pnpm_version"
else
  bad "pnpm does not run (install it with: sudo npm install -g pnpm@$wanted_pnpm)"
fi

if changes=$(as_service git -C "$APP_DIR" status --porcelain --untracked-files=no) && [[ -z $changes ]]; then
  ok "no local source edits"
else
  bad "local source edits block updates: $(echo "$changes" | head -n 5 | tr '\n' ' ')"
fi
if as_service git -C "$APP_DIR" ls-remote --exit-code https://github.com/elie222/rakazo.git refs/heads/main >/dev/null 2>&1; then
  ok "official source is reachable"
else
  bad "cannot reach the official source repository"
fi

free_gb=$(df -Pk /var/tmp | awk 'NR==2 {print int($4 / 1048576)}')
if ((free_gb >= 8)); then
  ok "${free_gb} GB free for test builds"
else
  bad "only ${free_gb} GB free on /var/tmp; a test build needs about 8 GB"
fi

# Updates migrate as DATABASE_MIGRATION_URL, or DATABASE_URL without one. That login must own
# the tables, and an earlier failed migration blocks every later one.
migration_url=$(systemctl show -p Environment --value rakazo-source-updater.service |
  grep -oE 'DATABASE_MIGRATION_URL=[^ "]+' | cut -d= -f2- || true)
for key in DATABASE_MIGRATION_URL DATABASE_URL; do
  [[ -n $migration_url ]] || migration_url=$(sed -n "s/^$key=//p" /etc/rakazo/env | head -n 1)
done
query="select (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r','p')
  and not pg_has_role(c.relowner, 'USAGE')),
  (select count(*) from _prisma_migrations where finished_at is null and rolled_back_at is null)"
# The URL goes through a pipe so a password never appears in the process list.
if result=$(printf '\\connect "%s"\n%s;\n' "$migration_url" "$query" |
  as_service psql -X -q -At -v ON_ERROR_STOP=1 -d postgres 2>&1); then
  IFS='|' read -r foreign unfinished <<<"$result"
  if ((foreign > 0)); then
    bad "$foreign tables belong to another database role, so updates cannot migrate them"
  elif ((unfinished > 0)); then
    bad "$unfinished failed migration(s) block updates (prisma migrate resolve, then pnpm db:migrate)"
  else
    ok "the updater can run database migrations"
  fi
else
  bad "the migration login cannot read the migration history. Set DATABASE_MIGRATION_URL for rakazo-source-updater: $(tail -n 1 <<<"$result")"
fi

# Runs the database backup the way an update does, inside the host control sandbox.
token=$(sed -n 's/^RAKAZO_HOST_CONTROL_TOKEN=//p' /etc/rakazo/host-control.env | head -n 1)
# Give the restarted services a moment before probing them.
sleep 10
reply=$(mktemp)
# The token goes through a pipe so it never appears in the process list.
code=$(printf 'header = "authorization: Bearer %s"\n' "$token" |
  curl -sS -o "$reply" -w '%{http_code}' --max-time 900 -X POST -K - \
    http://127.0.0.1:7094/backup || echo 000)
if [[ $code == 204 ]]; then
  ok "database backup"
else
  bad "backup (HTTP $code): $(tail -n 5 "$reply" | tr '\n' ' ')"
fi
rm -f "$reply"

for service in rakazo-api rakazo-worker rakazo-web rakazo-source-updater rakazo-host-control; do
  if systemctl is-active --quiet "$service.service"; then
    ok "$service is running"
  else
    bad "$service is not running (journalctl -u $service -n 50)"
  fi
done

echo ""
if ((problems == 0)); then
  echo "Ready. Use Settings, then Updates."
else
  echo "$problems problem(s) to fix before updates can work."
  exit 1
fi

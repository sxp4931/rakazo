#!/usr/bin/env bash
# Update the Rakazo laptop deployment: pull, install, build, migrate, restart.
# Installed as /usr/local/sbin/rakazo-update.
set -euo pipefail

APP_DIR=/opt/rakazo
ENV_FILE=/etc/rakazo/env

if [[ $EUID -ne 0 ]]; then
  exec sudo "$0" "$@"
fi

cd "$APP_DIR"

echo "==> fetching latest source"
sudo -u rakazo git pull --ff-only || {
  echo "This server has commits origin lacks, usually merges from Settings." >&2
  echo "Update from Settings, or set RAKAZO_SOURCE_UPDATE_FORK_BRANCH so merges are pushed." >&2
  exit 1
}

echo "==> installing dependencies, regenerating Prisma client, building web"
sudo -u rakazo bash -euo pipefail -c '
  set -a
  . '"$ENV_FILE"'
  set +a
  cd '"$APP_DIR"'
  CI=true pnpm install --frozen-lockfile --prod=false
  pnpm db:generate
  pnpm exec turbo run build --filter=@rakazo/api --filter=@rakazo/worker --filter=@rakazo/web
'

echo "==> applying database migrations"
sudo -u rakazo bash -euo pipefail -c '
  set -a
  . '"$ENV_FILE"'
  set +a
  cd '"$APP_DIR"'
  pnpm db:migrate
'

echo "==> restarting services"
systemctl restart rakazo-worker.service rakazo-api.service rakazo-web.service
systemctl try-restart rakazo-source-updater.service

echo "==> waiting for health"
for _ in $(seq 1 30); do
  if curl -fsS --max-time 5 http://127.0.0.1:3100/health >/dev/null 2>&1; then
    echo "healthy: $(curl -fsS http://127.0.0.1:3100/health)"
    exit 0
  fi
  sleep 5
done

echo "API did not report healthy within 150s; check journalctl -u rakazo-api -u rakazo-worker" >&2
exit 1

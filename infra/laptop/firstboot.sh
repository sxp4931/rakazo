#!/usr/bin/env bash
# Rakazo laptop appliance — first-boot bootstrap.
#
# Installed to /opt/rakazo-bootstrap/firstboot.sh by the preseed
# late_command and enabled as rakazo-firstboot.service. Idempotent: safe to
# re-run with `sudo /opt/rakazo-bootstrap/firstboot.sh --force`.
#
# What it does: installs Node 24 + pnpm + PostgreSQL, clones Rakazo into
# /opt/rakazo, generates all secrets on this machine (nothing secret ships in
# the ISO), runs migrations, installs the systemd units, and hardens the box
# for clamshell duty (lid ignored, no suspend, UFW, unattended upgrades).
set -euo pipefail

APP_DIR=/opt/rakazo
BOOTSTRAP_DIR=/opt/rakazo-bootstrap
ENV_FILE=/etc/rakazo/env
ENV_DIR=/etc/rakazo
LOG_FILE=/var/log/rakazo-firstboot.log
MARKER=/var/lib/rakazo/firstboot.done
SERVICE_USER=rakazo
API_PORT=3100
WEB_PORT=5173

log() { echo "[rakazo-firstboot] $*"; }

exec >>"$LOG_FILE" 2>&1
echo ""
echo "=== rakazo firstboot $(date -Is) pid $$ ==="

if [[ -f $MARKER && ${1:-} != "--force" ]]; then
  log "already completed ($MARKER exists); re-run with --force to bootstrap again"
  exit 0
fi

# Optional build-time overrides shipped in the ISO payload.
REPO_URL=https://github.com/sxp4931/rakazo.git
REPO_REF=main
ENABLE_TAILSCALE=0
if [[ -f $BOOTSTRAP_DIR/rakazo.conf ]]; then
  # shellcheck disable=SC1090
  source "$BOOTSTRAP_DIR/rakazo.conf"
fi

wait_for_network() {
  for i in $(seq 1 30); do
    if curl -fsS --max-time 10 -o /dev/null https://deb.debian.org/; then
      return 0
    fi
    log "waiting for outbound network (attempt $i/30)"
    sleep 10
  done
  return 1
}

if ! wait_for_network; then
  log "no outbound network; giving up (unit will retry)"
  exit 1
fi

export DEBIAN_FRONTEND=noninteractive

log "installing base packages"
apt-get update
apt-get install -y --no-install-recommends \
  git curl ca-certificates gnupg postgresql avahi-daemon libnss-mdns ufw \
  unattended-upgrades

log "installing Node.js 24 (NodeSource)"
install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key |
  gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" \
  >/etc/apt/sources.list.d/nodesource.list
apt-get update
apt-get install -y --no-install-recommends nodejs
log "node $(node --version)"

log "installing pnpm"
# Node's bundled corepack cannot start current pnpm releases. Once the source is
# cloned, pnpm switches itself to the version package.json names.
corepack disable || true
npm install --global pnpm@12.18.0
log "pnpm $(pnpm --version)"

systemctl enable --now postgresql

# --- secrets ---------------------------------------------------------------
# Everything secret is generated here, on the machine. The ISO carries none.
if [[ -f $ENV_FILE ]]; then
  log "$ENV_FILE already exists; keeping its secrets"
  PG_PASSWORD=$(
    sed -n 's|^DATABASE_URL=postgres://[^:]*:\([^@]*\)@.*|\1|p' "$ENV_FILE" |
      head -n1
  )
  if [[ -z $PG_PASSWORD ]]; then
    log "could not parse the database password out of $ENV_FILE"
    exit 1
  fi
else
  PG_PASSWORD=$(openssl rand -hex 24)
  AUTH_SECRET=$(openssl rand -base64 48 | tr -d '/+=\n')
  ENCRYPTION_KEY=$(openssl rand -hex 32)
fi

log "configuring PostgreSQL role and database"
runuser -u postgres -- psql -v ON_ERROR_STOP=1 <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rakazo') THEN
    CREATE ROLE rakazo LOGIN PASSWORD '$PG_PASSWORD';
  ELSE
    ALTER ROLE rakazo WITH LOGIN PASSWORD '$PG_PASSWORD';
  END IF;
END
\$\$;
SQL
if ! runuser -u postgres -- psql -tAc \
  "SELECT 1 FROM pg_database WHERE datname = 'rakazo'" | grep -q 1; then
  runuser -u postgres -- createdb -O rakazo rakazo
fi

LAN_IP=$(
  ip -4 route get 1.1.1.1 2>/dev/null |
    awk '{for (i = 1; i <= NF; i++) if ($i == "src") {print $(i + 1); exit}}'
)
log "primary LAN address: ${LAN_IP:-unknown}"

if [[ ! -f $ENV_FILE ]]; then
  log "writing $ENV_FILE"
  install -d -m 0750 -o root -g "$SERVICE_USER" "$ENV_DIR"
  cat >"$ENV_FILE" <<EOF
NODE_ENV=production
DATABASE_URL=postgres://rakazo:${PG_PASSWORD}@127.0.0.1:5432/rakazo
BETTER_AUTH_SECRET=${AUTH_SECRET}
ENCRYPTION_KEY=${ENCRYPTION_KEY}
BETTER_AUTH_URL=http://rakazo.local:${WEB_PORT}
WEB_ORIGIN=http://rakazo.local:${WEB_PORT}
API_URL=http://rakazo.local:${API_PORT}
RAKAZO_HOST=rakazo.local
API_PORT=${API_PORT}
WEB_PORT=${WEB_PORT}
API_PROXY_TARGET=http://127.0.0.1:${API_PORT}
SIGNUPS_ENABLED=true
DATA_DIR=/opt/rakazo/data
SANDBOX_PROVIDER=desktop
AGENT_RUNTIME=pi
WAKEUP_DRIVER=graphile
OPENROUTER_API_KEY=
PI_DEFAULT_PROVIDER=openrouter
PI_DEFAULT_MODEL=deepseek/deepseek-v4-flash-0731
LOG_LEVEL=info
COREPACK_ENABLE_DOWNLOAD_PROMPT=0
EOF
  chown root:"$SERVICE_USER" "$ENV_FILE"
  chmod 0640 "$ENV_FILE"
fi

ensure_env_assignment() {
  local key=$1 value=$2
  if ! grep -q "^${key}=" "$ENV_FILE"; then
    printf '%s=%s\n' "$key" "$value" >>"$ENV_FILE"
  fi
}

ensure_env_assignment RAKAZO_SOURCE_UPDATES_ENABLED true
ensure_env_assignment RAKAZO_UPDATER_TOKEN "$(openssl rand -hex 32)"
ensure_env_assignment RAKAZO_HOST_CONTROL_TOKEN "$(openssl rand -hex 32)"
ensure_env_assignment RAKAZO_DEPLOY_DIR "$APP_DIR"
ensure_env_assignment RAKAZO_SOURCE_UPDATER_STATE "$APP_DIR/.state/source-update-state.json"
ensure_env_assignment RAKAZO_SOURCE_UPDATER_BACKUP_DIR /var/lib/rakazo/source-update-backups
chown root:"$SERVICE_USER" "$ENV_FILE"
chmod 0640 "$ENV_FILE"
HOST_CONTROL_TOKEN=$(sed -n 's/^RAKAZO_HOST_CONTROL_TOKEN=//p' "$ENV_FILE" | head -n1)
install -d -m 0750 -o root -g "$SERVICE_USER" "$ENV_DIR"
printf 'RAKAZO_HOST_CONTROL_TOKEN=%s\n' "$HOST_CONTROL_TOKEN" >/etc/rakazo/host-control.env
chown root:root /etc/rakazo/host-control.env
chmod 0600 /etc/rakazo/host-control.env

# --- application source ----------------------------------------------------
id "$SERVICE_USER" >/dev/null 2>&1 || {
  log "user $SERVICE_USER missing (was the preseed used?)"
  exit 1
}

log "fetching Rakazo source ($REPO_URL @ $REPO_REF)"
if [[ ! -d $APP_DIR/.git ]]; then
  rm -rf "$APP_DIR"
  sudo -u "$SERVICE_USER" git clone --branch "$REPO_REF" "$REPO_URL" "$APP_DIR"
fi
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" \
  "$APP_DIR/data" "$APP_DIR/.cache" "$APP_DIR/.state" "$APP_DIR/.pnpm"
install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" \
  /var/lib/rakazo/source-update-backups
install -d -m 0700 -o root -g root /var/backups/rakazo

log "installing dependencies, generating the Prisma client, building the application"
sudo -u "$SERVICE_USER" bash -euo pipefail -c '
  set -a
  . /etc/rakazo/env
  set +a
  cd /opt/rakazo
  pnpm install --frozen-lockfile --prod=false
  pnpm db:generate
  pnpm exec turbo run build --filter=@rakazo/api --filter=@rakazo/worker --filter=@rakazo/web
'
log "applying database migrations"
sudo -u "$SERVICE_USER" bash -euo pipefail -c '
  set -a
  . /etc/rakazo/env
  set +a
  cd /opt/rakazo
  pnpm db:migrate
'

# --- services --------------------------------------------------------------
log "installing systemd units"
install -m 0644 \
  "$BOOTSTRAP_DIR/units/rakazo-api.service" \
  "$BOOTSTRAP_DIR/units/rakazo-worker.service" \
  "$BOOTSTRAP_DIR/units/rakazo-web.service" \
  "$BOOTSTRAP_DIR/units/rakazo-source-updater.service" \
  "$BOOTSTRAP_DIR/units/rakazo-host-control.service" \
  "$BOOTSTRAP_DIR/units/rakazo-backup-laptop.service" \
  "$BOOTSTRAP_DIR/units/rakazo-backup-laptop.timer" \
  /etc/systemd/system/
install -m 0755 \
  "$BOOTSTRAP_DIR/backup-laptop.sh" /usr/local/sbin/rakazo-backup-laptop
install -m 0755 \
  "$BOOTSTRAP_DIR/update-rakazo.sh" /usr/local/sbin/rakazo-update
install -m 0755 \
  "$BOOTSTRAP_DIR/rakazo-set-origin.sh" /usr/local/sbin/rakazo-set-origin
install -d -m 0755 /usr/local/lib/rakazo
install -o root -g root -m 0444 \
  "$BOOTSTRAP_DIR/host-control.mjs" /usr/local/lib/rakazo/host-control.mjs
systemctl daemon-reload

log "enabling and starting Rakazo services"
systemctl enable --now rakazo-host-control.service
systemctl enable --now rakazo-api.service rakazo-worker.service rakazo-web.service
systemctl enable --now rakazo-source-updater.service
systemctl enable --now rakazo-backup-laptop.timer

# --- clamshell / power behavior ---------------------------------------------
install -d /etc/systemd/logind.conf.d
printf '%s\n' \
  '[Login]' \
  'HandleLidSwitch=ignore' \
  'HandleLidSwitchExternalPower=ignore' \
  'HandleLidSwitchDocked=ignore' \
  >/etc/systemd/logind.conf.d/10-rakazo-clamshell.conf
systemctl restart systemd-logind || true
systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target || true

# --- swap safety net (old laptops) ------------------------------------------
total_swap_kb=$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo)
if [[ ${total_swap_kb:-0} -lt 1048576 ]] && [[ ! -f /swapfile ]]; then
  log "swap under 1 GiB; creating a 2 GiB /swapfile"
  if fallocate -l 2G /swapfile 2>/dev/null; then
    chmod 600 /swapfile
    mkswap /swapfile
    swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || \
      echo '/swapfile none swap sw 0 0' >>/etc/fstab
  else
    log "fallocate unavailable; skipping swapfile"
  fi
fi

# --- firewall ----------------------------------------------------------------
if ! ufw status | grep -q "Status: active"; then
  log "configuring UFW (deny incoming, allow SSH / web / mDNS)"
  ufw default deny incoming
  ufw default allow outgoing
  ufw allow OpenSSH comment "SSH admin"
  ufw allow "${WEB_PORT}/tcp" comment "Rakazo web UI"
  ufw allow 5353/udp comment "mDNS (rakazo.local)"
  ufw --force enable
fi

systemctl enable --now unattended-upgrades || true
systemctl enable --now avahi-daemon || true

# --- optional Tailscale (built with --with-tailscale) ------------------------
if [[ $ENABLE_TAILSCALE == 1 ]] && ! command -v tailscale >/dev/null 2>&1; then
  log "installing Tailscale"
  curl -fsSL https://tailscale.com/install.sh | sh
  systemctl enable --now tailscaled
  log "Tailscale installed; run 'sudo tailscale up' over SSH to join your tailnet"
fi

# --- login banner ------------------------------------------------------------
install -d /etc/update-motd.d
cat >/etc/update-motd.d/20-rakazo <<'EOF'
#!/usr/bin/env bash
echo ""
echo "  Rakazo appliance"
for svc in rakazo-api rakazo-worker rakazo-web; do
  printf "  %-14s %s\n" "$svc" "$(systemctl is-active "$svc.service" 2>/dev/null)"
done
echo ""
echo "  Web UI:      http://rakazo.local:5173  (first registered user owns the deployment)"
echo "  Health:      curl http://127.0.0.1:3100/health"
echo "  Logs:        journalctl -u rakazo-api -u rakazo-worker -u rakazo-web -f"
echo "  First boot:  tail /var/log/rakazo-firstboot.log"
echo "  Update:      sudo rakazo-update"
echo "  Backups:     /var/backups/rakazo (nightly 02:15)"
if command -v tailscale >/dev/null 2>&1 && [[ -e /var/run/tailscale/tailscaled.sock ]]; then
  echo "  Tailscale:   sudo tailscale up   # to join your tailnet"
fi
echo ""
EOF
chmod 0755 /etc/update-motd.d/20-rakazo

# --- done --------------------------------------------------------------------
install -d /var/lib/rakazo
touch "$MARKER"

log "waiting for the API health endpoint"
for i in $(seq 1 60); do
  if curl -fsS --max-time 5 "http://127.0.0.1:${API_PORT}/health" >/dev/null 2>&1; then
    log "API is healthy"
    break
  fi
  if [[ $i -eq 60 ]]; then
    log "WARNING: API did not become healthy within 5 minutes; check journalctl -u rakazo-api"
  fi
  sleep 5
done

log "bootstrap complete"
if [[ -n ${LAN_IP:-} ]]; then
  log "if rakazo.local does not resolve on a device, try http://${LAN_IP}:${WEB_PORT}"
fi

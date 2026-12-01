#!/usr/bin/env bash
# Re-point the deployment at a different origin and restart the stack.
# Installed as /usr/local/sbin/rakazo-set-origin.
#
#   sudo rakazo-set-origin http://192.168.1.50:5173
#
# Use this if mDNS (rakazo.local) does not resolve on one of your devices, or
# after pinning the laptop to a reserved DHCP address. All cookies and CORS
# checks follow BETTER_AUTH_URL / WEB_ORIGIN, so browse via the origin you set.
set -euo pipefail

ENV_FILE=/etc/rakazo/env

if [[ $EUID -ne 0 ]]; then
  exec sudo "$0" "$@"
fi

if [[ $# -ne 1 || ! $1 =~ ^http://[a-zA-Z0-9.-]+:[0-9]+$ ]]; then
  echo "usage: rakazo-set-origin http://<host>:5173" >&2
  exit 2
fi

origin=$1
host=${origin#http://}
host=${host%:*}
api_url="http://${host}:3100"

[[ -f $ENV_FILE ]] || {
  echo "$ENV_FILE not found; run the first-boot bootstrap first" >&2
  exit 1
}

tmp=$(mktemp)
awk -v web="$origin" -v api="$api_url" -v name="$host" '
  /^BETTER_AUTH_URL=/ { print "BETTER_AUTH_URL=" web; next }
  /^WEB_ORIGIN=/      { print "WEB_ORIGIN=" web; next }
  /^API_URL=/         { print "API_URL=" api; next }
  /^RAKAZO_HOST=/     { print "RAKAZO_HOST=" name; next }
  { print }
' "$ENV_FILE" >"$tmp"
install -m 0640 -o root -g rakazo "$tmp" "$ENV_FILE"
rm -f "$tmp"

systemctl restart rakazo-web.service rakazo-api.service rakazo-worker.service
echo "origin set to $origin (API at $api_url); services restarted"

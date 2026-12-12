# Rakazo laptop appliance (one USB stick, zero-touch install)

Turn an old x86-64 laptop into a headless Rakazo server: close the lid, keep
it plugged in, and it runs the API, worker, web UI, and Postgres — booting
straight into a working deployment with no interaction after power-on.

The appliance is a **Debian 13 netinst** ISO (~870 MB, fits a 4 GB USB stick)
rebuilt by `infra/laptop/build-usb.sh` with:

- a **preseed** that installs unattended (wipes the whole internal disk),
- a **first-boot script** that installs Node 24 + pnpm + PostgreSQL, clones
  Rakazo into `/opt/rakazo`, generates every secret **on the laptop**, runs
  migrations, and enables systemd services,
- systemd units for `rakazo-api` (:3100), `rakazo-worker`, and `rakazo-web`
  (Vite preview on :5173, which also proxies `/api`, `/rpc`, and the signed
  `/novnc` websocket).

No Docker runs on the laptop (Docker bot computers are the 8 GB-RAM path).
Bot commands run directly on the laptop via `SANDBOX_PROVIDER=desktop`, which
is the intended single-user, trusted-network mode. Switch to `e2b` later by
editing `/etc/rakazo/env` if you get an E2B key.

## Requirements

- The old laptop: x86-64, ≥2 GB RAM, one internal disk (everything on it is
  **erased**), and wired Ethernet for the install and first boot. Old laptops
  where Wi-Fi firmware would be needed are fine after install, but the
  unattended install itself assumes Ethernet.
- Your Mac (or any machine that can run `xorriso`): ~1 GB free disk for the
  ISO, and a 4 GB+ USB stick you can erase.
- One of: an SSH public key (recommended) or a generated one-time password
  for the first login.

## 1. Build the stick (on your Mac)

```bash
cd "Grok Bot"
bash infra/laptop/build-usb.sh --install-deps          # installs xorriso via brew
# recommended:
bash infra/laptop/build-usb.sh --ssh-key ~/.ssh/id_ed25519.pub --write /dev/diskN
```

Find the stick's disk number with `diskutil list` (look for the ~4 GB
removable disk). The script:

1. Downloads and sha256-verifies the pinned Debian 13.6 netinst ISO
   (cached in `infra/laptop/.build/downloads/`).
2. Renders credentials — your public key (SSH passwords then disabled,
   `sudo` passwordless for the `rakazo` user), or a generated one-time
   password printed once and saved to `infra/laptop/.build/usb-credentials.txt`
   (gitignored; you are forced to change it at first login). **No secret ever
   touches the repository.**
3. Patches the BIOS (ISOLINUX) and UEFI (GRUB) boot entries with
   `auto=true priority=critical preseed/file=/cdrom/preseed.cfg`.
4. Produces `infra/laptop/.build/rakazo-appliance-13.6.0-amd64.iso` and
   (with `--write`) dd's it onto the stick.

Useful flags: `--with-tailscale` (installs Tailscale at first boot for secure
remote access; run `sudo tailscale up` once over SSH), `--repo-url`/`--ref`
(deploy a fork or branch), `--iso PATH` (use an already-downloaded netinst
ISO).

## 2. Boot the laptop

Plug in Ethernet and power, insert the stick, power on, and pick the USB
entry in the boot menu if the firmware doesn't do it automatically. Then walk
away:

- The Debian installer runs fully unattended (~10 min), erasing the internal
  disk (guided LVM over the whole disk). The target disk is chosen as _the
  first internal disk_ — everything except the installer USB itself. **If the
  laptop has more than one internal disk, unplug the one you want to keep.**
- It reboots into Debian with the lid already neutered
  (`HandleLidSwitch=ignore`, suspend masked), so closing the lid never sleeps
  the machine.
- `rakazo-firstboot.service` runs next (~5–20 min on old hardware, retried
  automatically if the network flakes): packages, Node 24, pnpm,
  PostgreSQL, the clone, `pnpm install`, Prisma generate + `migrate deploy`,
  the web build, then it starts and enables the services, the nightly backup
  timer, UFW (SSH/5173/mDNS only), and unattended security upgrades.
  Progress lands in `/var/log/rakazo-firstboot.log` and
  `journalctl -u rakazo-firstboot`.

## 3. First use

Open **http://rakazo.local:5173** from any device on the LAN (mDNS via
avahi; IP literals also work — Vite allows them by default). If `.local`
doesn't resolve somewhere, `ssh rakazo@<laptop-ip>` and run:

```bash
sudo rakazo-set-origin http://192.168.1.50:5173   # switch everything to the IP
```

Add your OpenRouter key in-app (Rakazo supports per-user model keys, so no API
key is baked into the ISO). `SIGNUPS_ENABLED=true` — close signups or set
`SIGNUP_ALLOWLIST` in `/etc/rakazo/env` once your account exists, then
`sudo systemctl restart rakazo-api`.

Source updates require an explicitly provisioned deployment owner. Once your
account exists, assign it from the laptop. If it has not verified its email,
the bootstrap command also requires `OWNER_PASSWORD` and checks it before
verifying the account.

```bash
sudo -u rakazo bash -euo pipefail -c '
  set -a
  . /etc/rakazo/env
  set +a
  cd /opt/rakazo
  OWNER_EMAIL="owner@example.test" pnpm --filter @rakazo/api exec tsx src/cli/bootstrap-owner.ts
'
```

Only that account sees **Updates** in Settings. Reviews and applies run on the
laptop; applying is confirmed in Settings before the source is changed. See
[Source checkout updates on systemd](self-host-upgrading.md#source-checkout-updates-on-systemd)
for automatic daily updates and how overlapping changes are merged.

Updates from Settings never replace the root-owned helpers (the backup script,
host control and the service units). After a change to `infra/laptop` or
`infra/systemd`, or to check why updates fail, run on the laptop:

```bash
sudo /opt/rakazo/infra/laptop/repair-updater.sh
```

The backup taken before an update holds the database only. The nightly timer
also archives `data/` and keeps two such archives. Backups you name yourself are
never removed.

It installs files that run as root from a checkout the `rakazo` user can write,
so it shows each change and asks first. Read the changes before answering.

## 4. Day-to-day

```bash
ssh rakazo@rakazo.local
journalctl -u rakazo-api -u rakazo-worker -u rakazo-web -f   # logs
sudo rakazo-update                                           # git pull → install → migrate → restart → health check
ls /var/backups/rakazo/                                      # nightly 02:15 pg_dump + data/ archive, 7-day retention
```

Restore a backup: `runuser -u postgres -- pg_restore -d rakazo --clean
/var/backups/rakazo/<stamp>/rakazo.pg_dump`, untar `homes.tgz` over
`/opt/rakazo`, then `sudo systemctl restart rakazo-api rakazo-worker`.

### Git in the live checkout

`/opt/rakazo` and its `.git` belong to the `rakazo` service account. Run every
Git command there as `rakazo`, never as root, including read-only checks: a root
`git status` can refresh and rewrite `.git/index` as root, after which the
updater cannot read it. Use `sudo rakazo-update` for routine updates; never
replace its Git step with `sudo git ...` in `/opt/rakazo`. Disable optional
locks for reads to avoid an unnecessary index refresh:

```bash
sudo -u rakazo -H test -r /opt/rakazo/.git/index
sudo -u rakazo -H env GIT_OPTIONAL_LOCKS=0 git -C /opt/rakazo status --porcelain --untracked-files=no
sudo -u rakazo -H env GIT_OPTIONAL_LOCKS=0 git -C /opt/rakazo rev-parse --is-shallow-repository
```

The first command must succeed, and `status` must print no tracked changes.
If the last command prints `true`, the checkout is shallow. Settings may still
show pending commits, but installation requires full history. A Git bundle
from a shallow checkout can pass verification and still fail to restore into
an empty repository. Repeat these checks before and after every deployment.

Do not fetch, reset, gc, repair, or otherwise mutate the live checkout during a
routine check. If the index is unreadable, stop updates and fix only that path's
ownership or mode during an approved idle maintenance window with no updater or
Git command running. Never use recursive `chmod` or `chown` in the checkout or
its `.git`, and never delete or recreate the checkout to repair it.

Complete shallow history only during approved idle maintenance. Set
`APPROVED_FORK` to the independently verified, credential-free fork URL.
With shell tracing off, compare it to `origin` before fetching. Stop on any
error, then repeat the checks above before deploying.

```bash
test -n "$APPROVED_FORK" &&
  test "$(sudo -u rakazo -H git -C /opt/rakazo remote get-url origin)" = "$APPROVED_FORK" &&
  sudo -u rakazo -H git -C /opt/rakazo fetch --unshallow --no-tags --no-write-fetch-head -- "$APPROVED_FORK" refs/heads/main
```

### Optional fork sync

Merges made from Settings stay on the laptop unless fork sync is configured. To
enable it, point `origin` at the approved fork, give the `rakazo` service account
Git read and push access to the branch, and set
`RAKAZO_SOURCE_UPDATE_FORK_BRANCH=main` in `/etc/rakazo/env`. Keep any credential
out of the checkout, remote URLs, logs, and reports. Restart
`rakazo-source-updater` only while the updater and Git are idle and the operator
authorizes it. Verify the updater and API are healthy. After a successful
installation, confirm the remote branch equals the deployed commit:

```bash
curl -fsS http://127.0.0.1:7093/health
curl -fsS http://127.0.0.1:3100/health
sudo -u rakazo -H env GIT_OPTIONAL_LOCKS=0 git -C /opt/rakazo rev-parse HEAD
sudo -u rakazo -H env GIT_OPTIONAL_LOCKS=0 git -C /opt/rakazo ls-remote origin refs/heads/main
```

The updater pushes only after the new version passes its health check. A
failed push does not undo the deployment. Check the recovery message before
retrying a sync, and never force-push over new work on the fork.

Configuration lives in `/etc/rakazo/env` (root-owned, `rakazo`-readable,
0600-class secrets generated at first boot). Edit + restart the three units.

## Notes and limits

- **Secrets**: `BETTER_AUTH_SECRET`, `ENCRYPTION_KEY`, and the Postgres
  password are generated on the laptop and never leave it. The ISO contains
  only your public key or a one-time password that must be changed.
- **Stable address**: origins are pinned to `rakazo.local`; if your router
  can reserve a DHCP address, `rakazo-set-origin` to that IP is the most
  robust option.
- **Timezone** is UTC by default (`sudo timedatectl set-timezone ...`).
- **Docker computers** are intentionally absent (RAM). If the laptop has
  ≥8 GB you can later install Docker, set `SANDBOX_PROVIDER=docker`, and run
  the supervisor — see `docs/self-host.md`.
- **Re-running the bootstrap** is safe:
  `sudo /opt/rakazo-bootstrap/firstboot.sh --force` (idempotent).
- **The appliance installs what GitHub has**: firstboot clones
  `sxp4931/rakazo` at `main`. Push your local changes before building the
  stick if you want them included (the payload scripts themselves come from
  your checkout, so uncommitted `infra/laptop` changes do ship in the ISO).
- The installer ISO is Debian's, checksum-pinned in `build-usb.sh`; update
  `ISO_VERSION`/`ISO_SHA256` together when moving to a newer point release.

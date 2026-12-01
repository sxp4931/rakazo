#!/usr/bin/env bash
# Build the Rakazo laptop appliance USB stick.
#
#   infra/laptop/build-usb.sh [--ssh-key FILE] [--with-tailscale]
#                              [--repo-url URL] [--ref BRANCH]
#                              [--iso PATH] [--write /dev/diskN]
#                              [--install-deps] [--force]
#
# What it does:
#   1. Downloads the pinned Debian 13 netinst ISO (sha256-verified).
#   2. Renders the preseed with credentials you choose:
#        --ssh-key  bake a public key and disable SSH passwords
#        (default)  generate a one-time password, printed once and stored in
#                   .build/usb-credentials.txt (gitignored); you must change it
#                   at first login.
#      No secret is ever written into the repository.
#   3. Patches the BIOS and UEFI boot entries for fully automatic install.
#   4. Rebuilds a bootable hybrid ISO (~870 MB) with the preseed and the
#      appliance payload injected.
#   5. Optionally writes it straight to a USB stick (--write /dev/diskN).
#
# WARNING: the resulting stick erases the laptop's internal disk without
# asking. See docs/laptop-appliance.md.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
BUILD_DIR=$SCRIPT_DIR/.build
DL_DIR=$BUILD_DIR/downloads
RENDER_DIR=$BUILD_DIR/render
PAYLOAD_DIR=$BUILD_DIR/payload/rakazo

# Pinned installer image. Update together when a new point release ships.
ISO_VERSION=13.6.0
ISO_NAME=debian-${ISO_VERSION}-amd64-netinst.iso
ISO_SHA256=65273beed27b2df543b68b65630ba525cfbad8df2b12035732b2dff87d6664e7
ISO_URLS=(
  "https://cdimage.debian.org/debian-cd/current/amd64/iso-cd/${ISO_NAME}"
  "https://cdimage.debian.org/debian-cd/archive/${ISO_VERSION}/amd64/iso-cd/${ISO_NAME}"
)

REPO_URL=https://github.com/sxp4931/rakazo.git
REPO_REF=main
ENABLE_TAILSCALE=0
SSH_KEY_FILE=""
WRITE_DISK=""
LOCAL_ISO=""
INSTALL_DEPS=0
FORCE=0

PRESEED_PARAMS="auto=true priority=critical preseed/file=/cdrom/preseed.cfg"

usage() {
  sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

die() {
  echo "build-usb: $*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case $1 in
    --ssh-key)
      [[ $# -ge 2 ]] || die "--ssh-key needs a path"
      SSH_KEY_FILE=$2
      shift 2
      ;;
    --with-tailscale)
      ENABLE_TAILSCALE=1
      shift
      ;;
    --repo-url)
      [[ $# -ge 2 ]] || die "--repo-url needs a URL"
      REPO_URL=$2
      shift 2
      ;;
    --ref)
      [[ $# -ge 2 ]] || die "--ref needs a branch or tag"
      REPO_REF=$2
      shift 2
      ;;
    --iso)
      [[ $# -ge 2 ]] || die "--iso needs a path"
      LOCAL_ISO=$2
      shift 2
      ;;
    --write)
      [[ $# -ge 2 ]] || die "--write needs a disk like /dev/disk4"
      WRITE_DISK=$2
      shift 2
      ;;
    --install-deps) INSTALL_DEPS=1; shift ;;
    --force) FORCE=1; shift ;;
    -h | --help) usage ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

require_xorriso() {
  if command -v xorriso >/dev/null 2>&1; then
    return
  fi
  if [[ $INSTALL_DEPS -eq 1 ]] && command -v brew >/dev/null 2>&1; then
    brew install xorriso
    command -v xorriso >/dev/null 2>&1 && return
  fi
  die "xorriso not found. Install it with: brew install xorriso (or pass --install-deps)"
}

sha512_crypt() {
  local password=$1
  if command -v mkpasswd >/dev/null 2>&1; then
    mkpasswd -m sha-512 "$password"
  elif python3 -c 'import crypt' >/dev/null 2>&1; then
    python3 -c 'import crypt, sys; print(crypt.crypt(sys.argv[1], crypt.mksalt(crypt.METHOD_SHA512)))' "$password"
  elif openssl passwd -6 "test" >/dev/null 2>&1; then
    openssl passwd -6 "$password"
  else
    echo "no sha512-crypt tool found (mkpasswd, python3 crypt, or openssl -6)" >&2
    return 1
  fi
}

download_iso() {
  # Prints the ISO path on stdout (captured by the caller); all progress
  # chatter must stay on stderr.
  local dest=$DL_DIR/$ISO_NAME
  if [[ -n $LOCAL_ISO ]]; then
    [[ -f $LOCAL_ISO ]] || die "ISO not found: $LOCAL_ISO"
    echo "$LOCAL_ISO"
    return
  fi
  mkdir -p "$DL_DIR"
  if [[ ${FORCE:-0} == 1 && -f $dest ]]; then
    rm -f "$dest"
  fi
  if [[ -f $dest ]]; then
    echo "using cached $dest" >&2
    echo "$dest"
    return
  fi
  local url
  for url in "${ISO_URLS[@]}"; do
    echo "downloading $url" >&2
    if curl -fL --retry 3 -C - -o "$dest.part" "$url"; then
      mv "$dest.part" "$dest"
      echo "$dest"
      return
    fi
    rm -f "$dest.part"
  done
  die "could not download $ISO_NAME from any known mirror"
}

verify_iso() {
  local iso=$1 actual
  echo "verifying sha256 of $(basename "$iso")"
  actual=$(shasum -a 256 "$iso" | awk '{print $1}')
  [[ $actual == "$ISO_SHA256" ]] || die "sha256 mismatch: expected $ISO_SHA256, got $actual"
  echo "sha256 OK"
}

extract_boot_config() {
  local iso=$1
  rm -rf "$RENDER_DIR"
  mkdir -p "$RENDER_DIR"
  xorriso -osirrox on -indev "$iso" \
    -extract /boot/grub/grub.cfg "$RENDER_DIR/grub.cfg" \
    -extract /isolinux/txt.cfg "$RENDER_DIR/txt.cfg" \
    -end >/dev/null 2>&1
  [[ -s $RENDER_DIR/grub.cfg ]] || die "could not extract boot/grub/grub.cfg from the ISO"
  [[ -s $RENDER_DIR/txt.cfg ]] || die "could not extract isolinux/txt.cfg from the ISO"
}

# ' --- ' terminates the installer kernel command line in both the GRUB
# (UEFI) and ISOLINUX (BIOS) entries; append the preseed flags after it.
patch_boot_config() {
  local file
  for file in "$RENDER_DIR/grub.cfg" "$RENDER_DIR/txt.cfg"; do
    sed -i .orig "s| --- | --- ${PRESEED_PARAMS} |g" "$file"
    if ! grep -q "preseed/file=/cdrom/preseed.cfg" "$file"; then
      die "no boot entries patched in $(basename "$file"); installer layout changed?"
    fi
  done
}

render_preseed() {
  local password_hash=$1 late_extras=$2
  local line
  while IFS= read -r line; do
    line=${line//__RAKAZO_PASSWORD_HASH__/$password_hash}
    line=${line//__RAKAZO_LATE_EXTRAS__/$late_extras}
    printf '%s\n' "$line"
  done <"$SCRIPT_DIR/preseed.cfg" >"$RENDER_DIR/preseed.cfg"
  if grep -q '__RAKAZO_' "$RENDER_DIR/preseed.cfg"; then
    die "unrendered placeholders left in preseed"
  fi
}

stage_payload() {
  rm -rf "$BUILD_DIR/payload"
  mkdir -p "$PAYLOAD_DIR/units"
  install -m 0755 \
    "$SCRIPT_DIR/firstboot.sh" \
    "$SCRIPT_DIR/backup-laptop.sh" \
    "$SCRIPT_DIR/update-rakazo.sh" \
    "$SCRIPT_DIR/rakazo-set-origin.sh" \
    "$PAYLOAD_DIR/"
  install -m 0644 "$SCRIPT_DIR/../updater/src/host-control.mjs" "$PAYLOAD_DIR/host-control.mjs"
  install -m 0644 "$SCRIPT_DIR/rakazo-firstboot.service" "$PAYLOAD_DIR/"
  install -m 0644 \
    "$SCRIPT_DIR/../systemd/rakazo-api.service" \
    "$SCRIPT_DIR/../systemd/rakazo-worker.service" \
    "$SCRIPT_DIR/../systemd/rakazo-web.service" \
    "$SCRIPT_DIR/../systemd/rakazo-source-updater.service" \
    "$SCRIPT_DIR/../systemd/rakazo-host-control.service" \
    "$SCRIPT_DIR/../systemd/rakazo-backup-laptop.service" \
    "$SCRIPT_DIR/../systemd/rakazo-backup-laptop.timer" \
    "$PAYLOAD_DIR/units/"
  cat >"$PAYLOAD_DIR/rakazo.conf" <<EOF
REPO_URL=${REPO_URL}
REPO_REF=${REPO_REF}
ENABLE_TAILSCALE=${ENABLE_TAILSCALE}
EOF
  chmod 0644 "$PAYLOAD_DIR/rakazo.conf"
}

rebuild_iso() {
  local iso=$1 out=$2
  rm -f "$out"
  xorriso \
    -indev "$iso" \
    -outdev "$out" \
    -map "$RENDER_DIR/preseed.cfg" /preseed.cfg \
    -map "$BUILD_DIR/payload/rakazo" /rakazo \
    -map "$RENDER_DIR/grub.cfg" /boot/grub/grub.cfg \
    -map "$RENDER_DIR/txt.cfg" /isolinux/txt.cfg \
    -boot_image any replay \
    -end >/dev/null 2>&1 || die "xorriso failed to rebuild the ISO"
}

verify_output() {
  local out=$1 tmp
  tmp=$(mktemp -d)
  echo "verifying built ISO"
  # -extract has fixed arity, so a missing source file fails the run (the
  # variadic -ls would only warn).
  xorriso -osirrox on -indev "$out" \
    -extract /preseed.cfg "$tmp/preseed.cfg" \
    -extract /rakazo/firstboot.sh "$tmp/firstboot.sh" \
    -extract /boot/grub/grub.cfg "$tmp/grub.cfg" \
    -extract /isolinux/txt.cfg "$tmp/txt.cfg" \
    -end >/dev/null 2>&1 || die "expected files missing from the built ISO"
  grep -q "^d-i preseed/late_command string cp -r /cdrom/rakazo" "$tmp/preseed.cfg" ||
    die "preseed late_command missing from the built ISO"
  if grep -q "__RAKAZO_" "$tmp/preseed.cfg"; then
    die "unrendered placeholders left in the built preseed"
  fi
  grep -q "preseed/file=/cdrom/preseed.cfg" "$tmp/grub.cfg" ||
    die "patched GRUB entry missing from the built ISO"
  grep -q "preseed/file=/cdrom/preseed.cfg" "$tmp/txt.cfg" ||
    die "patched ISOLINUX entry missing from the built ISO"
  rm -rf "$tmp"
  xorriso -indev "$out" -report_el_torito plain -end </dev/null 2>/dev/null | head -n 12 || true
  echo "built ISO verification OK"
}

write_stick() {
  local out=$1 disk=$WRITE_DISK rdisk answer
  [[ $disk =~ ^/dev/disk[0-9]+$ ]] || die "--write expects a whole disk like /dev/disk4 (run diskutil list)"
  echo
  diskutil info "$disk" | grep -E "Device / Media Name|Disk Size|Protocol" || true
  echo
  printf "This will ERASE %s and write the installer to it. Type YES to continue: " "$disk"
  read -r answer
  [[ $answer == "YES" ]] || die "aborted"
  diskutil unmountDisk "$disk" >/dev/null
  rdisk=/dev/r${disk#/dev/}
  echo "writing $out to $rdisk (this takes a few minutes; no progress bar on macOS dd)"
  sudo dd if="$out" of="$rdisk" bs=4m
  diskutil eject "$disk" || true
  echo "stick written and ejected"
}

main() {
  require_xorriso
  mkdir -p "$BUILD_DIR"

  local iso out password_hash late_extras
  iso=$(download_iso)
  verify_iso "$iso"

  if [[ -n $SSH_KEY_FILE ]]; then
    SSH_KEY_FILE=${SSH_KEY_FILE/#\~/$HOME}
    [[ -f $SSH_KEY_FILE ]] || die "SSH key not found: $SSH_KEY_FILE"
    grep -q '^ssh-' "$SSH_KEY_FILE" || die "$SSH_KEY_FILE does not look like a public key (expected ssh-...)"
    stage_payload
    install -m 0644 "$SSH_KEY_FILE" "$PAYLOAD_DIR/ssh.pub"
    password_hash="!"
    late_extras="mkdir -p /target/home/rakazo/.ssh; cat /cdrom/rakazo/ssh.pub >> /target/home/rakazo/.ssh/authorized_keys; chmod 700 /target/home/rakazo/.ssh; chmod 600 /target/home/rakazo/.ssh/authorized_keys; in-target chown -R rakazo:rakazo /home/rakazo/.ssh; echo 'PasswordAuthentication no' > /target/etc/ssh/sshd_config.d/99-rakazo-appliance.conf; echo 'KbdInteractiveAuthentication no' >> /target/etc/ssh/sshd_config.d/99-rakazo-appliance.conf; echo 'rakazo ALL=(ALL) NOPASSWD:ALL' > /target/etc/sudoers.d/rakazo-appliance; chmod 0440 /target/etc/sudoers.d/rakazo-appliance"
    echo "SSH: public key baked, password login disabled, sudo without password for 'rakazo'"
  else
    stage_payload
    local password
    password=$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-16)
    password_hash=$(sha512_crypt "$password") || die "cannot generate the password hash"
    late_extras="in-target chage -d 0 rakazo || true"
    umask 077
    {
      echo "Rakazo appliance USB credentials"
      echo "generated: $(date)"
      echo "SSH user:     rakazo"
      echo "SSH password: $password (you MUST change it at first login: passwd)"
    } >"$BUILD_DIR/usb-credentials.txt"
    echo
    echo "  ONE-TIME SSH PASSWORD: $password"
    echo "  (also saved to infra/laptop/.build/usb-credentials.txt — change it at first login)"
  fi

  extract_boot_config "$iso"
  patch_boot_config
  render_preseed "$password_hash" "$late_extras"

  out=$BUILD_DIR/rakazo-appliance-${ISO_VERSION}-amd64.iso
  rebuild_iso "$iso" "$out"
  verify_output "$out"

  echo
  echo "appliance ISO ready: $out ($(du -h "$out" | awk '{print $1}'))"
  if [[ -z $WRITE_DISK ]]; then
    echo "write it with:  sudo dd if=$out of=/dev/rdiskN bs=4m"
    echo "or with balenaEtcher, then boot the laptop from the stick (Ethernet plugged in)."
  else
    write_stick "$out"
  fi
}

main

#!/usr/bin/env bash
# Cursor Cloud Agent Build: install repo deps and (when /dev/kvm exists)
# pre-bake an Ubuntu 24.04 KVM guest with Docker Swarm + Dokploy + Switchyard.
#
# Idempotent. Disk artifacts live in /var/lib/switchyard-vm (persistent).
# FORCE_REBAKE=1 recreates guest.qcow2 even when .baked is present.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

cleanup() {
  # Any QEMU we started must not leak into the Build snapshot as a live process.
  # A successful bake already powered the guest off; this is then a no-op.
  if qemu_running; then
    warn "install.sh exiting with QEMU still running — stopping it"
    stop_qemu
  fi
}
trap cleanup EXIT

log "Repo root: $REPO_ROOT"

install_repo_deps() {
  local dir
  for dir in cli dashboard mcp desktop; do
    local pkg="$REPO_ROOT/$dir"
    if [[ ! -f "$pkg/package-lock.json" ]]; then
      warn "Skipping $dir (no package-lock.json)"
      continue
    fi
    if [[ -d "$pkg/node_modules" ]]; then
      log "npm deps already present in $dir"
      continue
    fi
    log "npm ci in $dir"
    (cd "$pkg" && npm ci --no-audit --no-fund)
    ok "npm ci finished in $dir"
  done
}

install_host_packages() {
  local pkgs=()
  local p
  for p in qemu-system-x86 qemu-utils cloud-image-utils openssh-client curl; do
    if ! dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep -q 'install ok installed'; then
      pkgs+=("$p")
    fi
  done
  if ((${#pkgs[@]} == 0)); then
    log "Host packages already installed"
    return 0
  fi
  log "Installing host packages: ${pkgs[*]}"
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y "${pkgs[@]}"
  ok "Host packages installed"
}

ensure_base_image() {
  if [[ -f "$BASE_IMG" && -s "$BASE_IMG" ]]; then
    log "Ubuntu cloud image already present: $BASE_IMG"
    return 0
  fi
  log "Downloading Ubuntu 24.04 cloud image"
  local tmp="${BASE_IMG}.partial"
  rm -f "$tmp"
  curl -fL --retry 5 --retry-delay 3 --retry-all-errors -o "$tmp" "$CLOUD_IMAGE_URL"
  mv "$tmp" "$BASE_IMG"
  ok "Downloaded $(du -h "$BASE_IMG" | awk '{print $1}') image to $BASE_IMG"
}

ensure_ssh_key() {
  if [[ -f "$SSH_KEY" && -f "${SSH_KEY}.pub" ]]; then
    chmod 600 "$SSH_KEY"
    log "SSH key already present"
    return 0
  fi
  log "Generating throwaway ed25519 keypair"
  rm -f "$SSH_KEY" "${SSH_KEY}.pub"
  ssh-keygen -t ed25519 -N "" -f "$SSH_KEY" -C "switchyard-nested-vm" >/dev/null
  chmod 600 "$SSH_KEY"
  chmod 644 "${SSH_KEY}.pub"
  ok "Wrote $SSH_KEY"
}

ensure_seed_iso() {
  if [[ -f "$SEED_ISO" && -f "$SSH_KEY.pub" ]]; then
    log "cloud-init seed already present: $SEED_ISO"
    return 0
  fi
  command -v cloud-localds >/dev/null 2>&1 || die "cloud-localds missing (package cloud-image-utils)"
  local pubkey userdata metadata
  pubkey="$(cat "${SSH_KEY}.pub")"
  userdata="$VM_DIR/user-data"
  metadata="$VM_DIR/meta-data"
  cat >"$userdata" <<EOF
#cloud-config
hostname: switchyard-vm
manage_etc_hosts: true
disable_root: true
ssh_pwauth: false
package_update: false
package_upgrade: false
users:
  - name: ubuntu
    gecos: Switchyard
    groups: [adm, sudo]
    shell: /bin/bash
    sudo: ALL=(ALL) NOPASSWD:ALL
    lock_passwd: true
    ssh_authorized_keys:
      - ${pubkey}
EOF
  cat >"$metadata" <<'EOF'
instance-id: iid-switchyard-nested
local-hostname: switchyard-vm
EOF
  cloud-localds "$SEED_ISO" "$userdata" "$metadata"
  ok "Wrote cloud-init seed $SEED_ISO"
}

create_overlay() {
  log "Creating 20G qcow2 overlay backed by $(basename "$BASE_IMG")"
  rm -f "$GUEST_QCOW"
  local fmt
  fmt="$(qemu-img info --output=json "$BASE_IMG" | python3 -c 'import json,sys; print(json.load(sys.stdin)["format"])')"
  qemu-img create -f qcow2 -b "$BASE_IMG" -F "$fmt" "$GUEST_QCOW" 20G >/dev/null
  qemu-img info "$GUEST_QCOW"
  ok "Created $GUEST_QCOW"
}

bake_guest() {
  if [[ -f "$GUEST_QCOW" ]]; then
    log "Reusing existing overlay $GUEST_QCOW (guest-setup is idempotent)"
  else
    create_overlay
  fi
  start_qemu
  wait_for_ssh 180 || die "Guest SSH did not come up during bake (see $CONSOLE_LOG)"

  log "Running guest-setup.sh inside the VM"
  guest_ssh bash -s <"$SCRIPT_DIR/guest-setup.sh"

  log "Powering off guest cleanly so guest.qcow2 is flushed before the Build snapshot"
  guest_ssh sudo systemctl poweroff || true
  wait_qemu_exit 90
  touch "$BAKED_MARK"
  ok "Bake complete ($BAKED_MARK)"
}

install_repo_deps
ensure_vm_dir

if [[ ! -e /dev/kvm ]]; then
  warn "/dev/kvm is missing — skipping nested VM bake so non-nested Builds still succeed."
  warn "Enable nested virtualization on this environment (virtualization: nested) and rebuild."
  exit 0
fi
if [[ ! -r /dev/kvm || ! -w /dev/kvm ]]; then
  warn "/dev/kvm exists but is not read/write for $(id -un) — skipping nested VM bake."
  ls -l /dev/kvm || true
  exit 0
fi

install_host_packages
ensure_base_image
ensure_ssh_key
ensure_seed_iso

if [[ "${FORCE_REBAKE:-0}" == "1" ]]; then
  log "FORCE_REBAKE=1 — discarding previous overlay"
  if qemu_running; then
    stop_qemu
  fi
  rm -f "$GUEST_QCOW" "$BAKED_MARK"
fi

if [[ -f "$BAKED_MARK" && -f "$GUEST_QCOW" ]]; then
  ok "Nested VM already baked ($(stat -c %y "$BAKED_MARK" 2>/dev/null || echo present))"
  exit 0
fi

bake_guest

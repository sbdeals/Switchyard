#!/usr/bin/env bash
# Cursor Cloud Agent start: boot the pre-baked nested VM and tunnel Dokploy
# + Switchyard to the host loopback. Idempotent.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

ensure_vm_dir

if [[ ! -e /dev/kvm ]]; then
  warn "/dev/kvm is missing — nested Switchyard VM will not start (agent continues)."
  exit 0
fi
if [[ ! -r /dev/kvm || ! -w /dev/kvm ]]; then
  warn "/dev/kvm is not usable by $(id -un) — nested Switchyard VM will not start."
  ls -l /dev/kvm || true
  exit 0
fi
if [[ ! -f "$GUEST_QCOW" ]]; then
  warn "Missing $GUEST_QCOW — run the environment install/build to bake the nested VM."
  exit 0
fi
if [[ ! -f "$SSH_KEY" ]]; then
  warn "Missing $SSH_KEY — cannot SSH into the nested VM."
  exit 0
fi
chmod 600 "$SSH_KEY"

start_qemu
wait_for_ssh 90 || die "Guest SSH did not come up within 90s (see $CONSOLE_LOG)"
start_tunnel
if wait_for_health 90; then
  print_ready_summary
  exit 0
fi
die "Switchyard did not become healthy within 90s. Try: ssh -i $SSH_KEY -o StrictHostKeyChecking=no -p $SSH_PORT $SSH_USER@$SSH_HOST"

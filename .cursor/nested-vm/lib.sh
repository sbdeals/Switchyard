#!/usr/bin/env bash
# Host-side helpers for the nested Switchyard KVM guest.
# Sourced by install.sh and start.sh. Do not execute directly.

VM_DIR="${VM_DIR:-/var/lib/switchyard-vm}"
BASE_IMG="${BASE_IMG:-$VM_DIR/noble-base.img}"
GUEST_QCOW="${GUEST_QCOW:-$VM_DIR/guest.qcow2}"
SEED_ISO="${SEED_ISO:-$VM_DIR/seed.iso}"
SSH_KEY="${SSH_KEY:-$VM_DIR/id_ed25519}"
QEMU_PIDFILE="${QEMU_PIDFILE:-$VM_DIR/qemu.pid}"
TUNNEL_PIDFILE="${TUNNEL_PIDFILE:-$VM_DIR/tunnel.pid}"
CONSOLE_LOG="${CONSOLE_LOG:-$VM_DIR/console.log}"
BAKED_MARK="${BAKED_MARK:-$VM_DIR/.baked}"
SSH_PORT="${SSH_PORT:-2222}"
SSH_USER="${SSH_USER:-ubuntu}"
SSH_HOST="${SSH_HOST:-127.0.0.1}"
QEMU_MEM_MB="${QEMU_MEM_MB:-6144}"
QEMU_SMP="${QEMU_SMP:-2}"
CLOUD_IMAGE_URL="${CLOUD_IMAGE_URL:-https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img}"

log()  { printf '\033[0;34m[nested-vm]\033[0m %s\n' "$*"; }
ok()   { printf '\033[0;32m[nested-vm]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[nested-vm]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[0;31m[nested-vm]\033[0m %s\n' "$*" >&2; exit 1; }

ensure_vm_dir() {
  sudo mkdir -p "$VM_DIR"
  sudo chown "$(id -un):$(id -gn)" "$VM_DIR"
}

qemu_pid() {
  if [[ -f "$QEMU_PIDFILE" ]]; then
    cat "$QEMU_PIDFILE" 2>/dev/null || true
  fi
}

qemu_running() {
  local pid
  pid="$(qemu_pid)"
  [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null
}

stop_qemu() {
  local pid
  pid="$(qemu_pid)"
  if [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null; then
    log "Stopping QEMU (pid $pid)"
    kill "$pid" 2>/dev/null || true
    local i
    for i in $(seq 1 30); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "$pid" 2>/dev/null; then
      warn "QEMU did not exit; sending SIGKILL"
      kill -9 "$pid" 2>/dev/null || true
    fi
  fi
  rm -f "$QEMU_PIDFILE"
}

# Wait until a QEMU pidfile process is gone (used after ACPI poweroff).
wait_qemu_exit() {
  local pid timeout="${1:-90}"
  pid="$(qemu_pid)"
  if [[ -z "${pid:-}" ]]; then
    rm -f "$QEMU_PIDFILE"
    return 0
  fi
  local i
  for i in $(seq 1 "$timeout"); do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$QEMU_PIDFILE"
      ok "QEMU exited after poweroff"
      return 0
    fi
    sleep 1
  done
  warn "QEMU still running after ${timeout}s; forcing stop"
  stop_qemu
}

start_qemu() {
  if qemu_running; then
    log "QEMU already running (pid $(qemu_pid))"
    return 0
  fi
  if [[ -f "$QEMU_PIDFILE" ]]; then
    rm -f "$QEMU_PIDFILE"
  fi
  [[ -f "$GUEST_QCOW" ]] || die "Missing guest disk: $GUEST_QCOW"
  [[ -f "$SEED_ISO" ]] || die "Missing cloud-init seed: $SEED_ISO"
  command -v qemu-system-x86_64 >/dev/null 2>&1 || die "qemu-system-x86_64 is not installed"

  log "Starting QEMU/KVM (kvm, host cpu, ${QEMU_MEM_MB}M, smp ${QEMU_SMP}, ssh ${SSH_HOST}:${SSH_PORT})"
  : >"$CONSOLE_LOG"
  qemu-system-x86_64 \
    -name switchyard-nested \
    -enable-kvm \
    -cpu host \
    -m "$QEMU_MEM_MB" \
    -smp "$QEMU_SMP" \
    -drive "file=${GUEST_QCOW},if=virtio,format=qcow2,cache=writeback,discard=unmap" \
    -cdrom "$SEED_ISO" \
    -netdev "user,id=net0,hostfwd=tcp:${SSH_HOST}:${SSH_PORT}-:22" \
    -device virtio-net-pci,netdev=net0 \
    -display none \
    -serial "file:${CONSOLE_LOG}" \
    -pidfile "$QEMU_PIDFILE" \
    -daemonize
  local pid
  pid="$(qemu_pid)"
  [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null || {
    warn "QEMU failed to start; last console lines:"
    tail -n 80 "$CONSOLE_LOG" 2>/dev/null || true
    die "QEMU did not daemonize"
  }
  ok "QEMU started (pid $pid)"
}

ssh_opts() {
  # Shared ssh/scp options. Port flag differs (ssh -p / scp -P).
  printf '%s\n' \
    -i "$SSH_KEY" \
    -o StrictHostKeyChecking=no \
    -o UserKnownHostsFile=/dev/null \
    -o GlobalKnownHostsFile=/dev/null \
    -o IdentitiesOnly=yes \
    -o LogLevel=ERROR \
    -o ServerAliveInterval=30
}

guest_ssh() {
  # shellcheck disable=SC2046
  ssh $(ssh_opts) -o ConnectTimeout=10 -p "$SSH_PORT" "${SSH_USER}@${SSH_HOST}" "$@"
}

wait_for_ssh() {
  local timeout="${1:-90}"
  local i
  log "Waiting up to ${timeout}s for SSH on ${SSH_HOST}:${SSH_PORT}"
  for i in $(seq 1 "$timeout"); do
    if [[ -f "$SSH_KEY" ]] && ssh $(ssh_opts) -o ConnectTimeout=2 -p "$SSH_PORT" "${SSH_USER}@${SSH_HOST}" true 2>/dev/null; then
      ok "SSH is up"
      return 0
    fi
    sleep 1
  done
  warn "SSH wait timed out. Last console lines:"
  tail -n 80 "$CONSOLE_LOG" 2>/dev/null || true
  return 1
}

tunnel_pid() {
  if [[ -f "$TUNNEL_PIDFILE" ]]; then
    cat "$TUNNEL_PIDFILE" 2>/dev/null || true
  fi
}

tunnel_running() {
  local pid
  pid="$(tunnel_pid)"
  [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null
}

start_tunnel() {
  if tunnel_running; then
    log "SSH tunnel already running (pid $(tunnel_pid))"
    return 0
  fi
  rm -f "$TUNNEL_PIDFILE"
  [[ -f "$SSH_KEY" ]] || die "Missing SSH key: $SSH_KEY"
  log "Starting SSH local port-forward for Dokploy :3000 and Switchyard :3001"
  # -f backgrounds ssh after forwarding is established. QEMU user-mode hostfwd
  # cannot reach guest 127.0.0.1:3001 (Switchyard binds loopback), so we tunnel.
  ssh -f -N \
    $(ssh_opts) \
    -o ExitOnForwardFailure=yes \
    -o ConnectTimeout=10 \
    -p "$SSH_PORT" \
    -L 127.0.0.1:3000:127.0.0.1:3000 \
    -L 127.0.0.1:3001:127.0.0.1:3001 \
    "${SSH_USER}@${SSH_HOST}"
  local pid=""
  local i
  for i in $(seq 1 10); do
    pid="$(pgrep -n -u "$(id -u)" -f "ssh .* -L 127.0.0.1:3000:127.0.0.1:3000" || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      echo "$pid" >"$TUNNEL_PIDFILE"
      ok "SSH tunnel pid $pid"
      return 0
    fi
    sleep 0.2
  done
  die "SSH tunnel failed to stay up (ExitOnForwardFailure). Is :3000/:3001 already bound?"
}

stop_tunnel() {
  local pid
  pid="$(tunnel_pid)"
  if [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null; then
    log "Stopping SSH tunnel (pid $pid)"
    kill "$pid" 2>/dev/null || true
  fi
  rm -f "$TUNNEL_PIDFILE"
}

json_health_ok() {
  python3 -c '
import json, sys
raw = sys.stdin.read().strip()
try:
    data = json.loads(raw)
except Exception:
    sys.exit(1)
sys.exit(0 if data.get("ok") is True and data.get("dokploy") is True else 1)
'
}

wait_for_health() {
  local timeout="${1:-90}"
  local body=""
  local i
  log "Waiting up to ${timeout}s for http://127.0.0.1:3001/api/health?deep=1"
  for i in $(seq 1 "$timeout"); do
    body="$(curl -fsS --max-time 3 "http://127.0.0.1:3001/api/health?deep=1" 2>/dev/null || true)"
    if [[ -n "$body" ]] && printf '%s' "$body" | json_health_ok; then
      ok "Switchyard health: $body"
      return 0
    fi
    sleep 1
  done
  warn "Last health body: ${body:-<empty>}"
  return 1
}

print_ready_summary() {
  cat <<EOF
Nested Switchyard VM is ready.
  SSH:        ssh -i ${SSH_KEY} -o StrictHostKeyChecking=no -p ${SSH_PORT} ${SSH_USER}@${SSH_HOST}
  Dokploy:    http://127.0.0.1:3000
  Switchyard: http://127.0.0.1:3001
  Console:    ${CONSOLE_LOG}
EOF
}

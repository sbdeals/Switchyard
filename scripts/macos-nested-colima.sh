#!/bin/bash
# Start a Swarm-capable Docker engine on a nested macOS VM.
#
# Docker Desktop needs Apple Virtualization / HVF. Nested Cloud Agent VMs
# report kern.hv.supported=0, and Docker Desktop 4.x then exits with:
#   "Your CPU has no virtualization support"
# Colima with --vm-type qemu falls back to TCG (slow, but it runs Linux
# containers). virtiofs is VZ-only; use 9p. OrbStack is not available here.
#
# Usage: scripts/macos-nested-colima.sh
set -euo pipefail

if [ "$(uname -s)" != "Darwin" ]; then
  echo "This helper is for macOS." >&2
  exit 1
fi

if ! command -v brew >/dev/null 2>&1; then
  echo "Install Homebrew first: https://brew.sh" >&2
  exit 1
fi

brew list docker >/dev/null 2>&1 || brew install docker
brew list colima >/dev/null 2>&1 || brew install colima lima qemu

# Docker Desktop leaves credsStore=desktop in ~/.docker/config.json, which
# breaks the standalone CLI (docker-credential-desktop is not on PATH).
if [ -f "$HOME/.docker/config.json" ] && command -v python3 >/dev/null 2>&1; then
  python3 - "$HOME/.docker/config.json" <<'PY'
import json, sys
path = sys.argv[1]
with open(path) as f:
    data = json.load(f)
if data.get("credsStore") == "desktop":
    del data["credsStore"]
    with open(path, "w") as f:
        json.dump(data, f, indent="\t")
        f.write("\n")
PY
fi

cpus="${COLIMA_CPUS:-2}"
memory="${COLIMA_MEMORY:-4}"
disk="${COLIMA_DISK:-20}"

if colima status >/dev/null 2>&1; then
  echo "Colima is already running."
else
  echo "Starting Colima with QEMU (TCG if HVF is unavailable)..."
  colima start \
    --vm-type qemu \
    --mount-type 9p \
    --cpu "$cpus" \
    --memory "$memory" \
    --disk "$disk" \
    --runtime docker \
    --arch aarch64
fi

export DOCKER_HOST="unix://${HOME}/.colima/default/docker.sock"
docker version --format 'Docker {{.Server.Version}} ({{.Server.Os}}/{{.Server.Arch}})'
if [ "$(docker info --format '{{.Swarm.LocalNodeState}}')" != "active" ]; then
  docker swarm init --advertise-addr 127.0.0.1
fi
echo "Engine ready. DOCKER_HOST=$DOCKER_HOST"

#!/usr/bin/env bash
# Launch Dokploy on this machine. Idempotent: safe to run repeatedly.
#
# - Brings up the Docker daemon (with the Docker Hub mirror) if it isn't running.
# - If Dokploy is already deployed, just reports status and exits.
# - Otherwise runs the official Dokploy installer, forcing DNS round-robin
#   endpoint mode (this kernel lacks IP_VS, so Swarm VIP routing does not work).
#
# Usage:  sudo scripts/dokploy-up.sh [--no-http-logs]
# Env:    ADVERTISE_ADDR   override the Swarm advertise IP (auto-detected by default)
#         DOKPLOY_VERSION  pin a Dokploy version (defaults to "latest")
#         FORCE=1          reinstall even when leftover Dokploy data volumes exist
#         SWITCHYARD_HTTP_LOGS=0  skip HTTP logging convergence for this invocation

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib.sh
. "$SCRIPT_DIR/lib.sh"

if [ "${1:-}" = "--no-http-logs" ]; then export SWITCHYARD_HTTP_LOGS=0; fi

require_root
ensure_docker

if service_exists dokploy; then
  ok "Dokploy is already deployed."
  # Converge the Traefik metrics config so existing installs pick it up too.
  converge_traefik_metrics
  bash "$SCRIPT_DIR/http-logs.sh"
  # Via bash, not direct exec: the npm-bundled copy of these scripts has no
  # execute bit (packed on Windows, where the bit doesn't exist).
  exec bash "$SCRIPT_DIR/dokploy-status.sh"
fi

ADVERTISE_ADDR="$(detect_advertise_addr)"
[ -n "$ADVERTISE_ADDR" ] || die "Could not detect an advertise address; set ADVERTISE_ADDR."
log "Using Swarm advertise address: $ADVERTISE_ADDR"

# Re-install trap: the installer runs `docker swarm leave --force`, which removes
# the service of every app and database Dokploy has deployed, along with the
# Swarm secrets. Docker *volumes* survive, and the installer gives a leftover
# dokploy-postgres volume the new password, so projects and settings come back.
# The apps don't. Refuse to walk into that unless the caller explicitly opts in.
if [ "${FORCE:-0}" != "1" ] && docker volume inspect dokploy-postgres >/dev/null 2>&1; then
  die "Found Dokploy's data from an earlier install (the dokploy-postgres volume).
FORCE=1 installs Dokploy again and keeps that data: your projects and settings come back,
but every app and database you've deployed stops until you deploy it again. Their stored
data is kept. To delete Dokploy's data and start fresh: scripts/dokploy-down.sh --purge"
fi

# Cleanup trap: if a previous install created the Traefik container before the
# Dokploy app wrote its config, Docker turned the traefik.yml bind-mount source
# into a *directory*, which crash-loops Traefik forever. Clear it so the app
# can write the real file.
if [ -d /etc/dokploy/traefik/traefik.yml ]; then
  warn "Removing bogus /etc/dokploy/traefik/traefik.yml directory left by a failed install."
  rm -rf /etc/dokploy/traefik/traefik.yml
fi

log "Running the official Dokploy installer (forcing --endpoint-mode dnsrr)..."
# The upstream installer only switches to dnsrr when it detects a Proxmox LXC
# container. We set container=lxc so that code path is taken on this IPVS-less
# kernel. The registry mirror is already applied at the daemon level.
#
# DOKPLOY_VERSION defaults to "latest": the installer's own version detection
# follows a github.com redirect, and behind proxies that block it the "version"
# silently becomes a URL, producing an invalid image tag.
tmp="$(mktemp)"
curl -fsSL https://dokploy.com/install.sh -o "$tmp"
ADVERTISE_ADDR="$ADVERTISE_ADDR" \
DOKPLOY_VERSION="${DOKPLOY_VERSION:-latest}" \
container=lxc \
  bash "$tmp"
rm -f "$tmp"

# The installer prints "Congratulations" even when service creation failed, so
# verify the service actually exists before waiting on its health.
service_exists dokploy \
  || die "The installer finished but the 'dokploy' service was not created. Check the installer output above."

log "Waiting for the Dokploy app to become healthy..."
if wait_dokploy_healthy 80 && wait_dokploy_http 40; then
  ok "Dokploy is healthy and serving HTTP."
else
  warn "Dokploy is not serving HTTP yet; check 'scripts/dokploy-status.sh' and the service logs."
fi

# Turn on Traefik Prometheus metrics for the dashboard's HTTP panels (safe
# no-op until Dokploy has generated traefik.yml).
converge_traefik_metrics
bash "$SCRIPT_DIR/http-logs.sh"

exec bash "$SCRIPT_DIR/dokploy-status.sh"

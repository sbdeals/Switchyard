#!/usr/bin/env bash
# Tear down the Dokploy stack.
#   Usage: sudo scripts/dokploy-down.sh [--purge]
#   --purge also removes control-plane secrets/data and dokploy-network unless
#   deployed workloads still need that shared network.
#   Env:   SWITCHYARD_CONFIRMED=1  don't warn or ask (the CLI does that itself)

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib.sh
. "$SCRIPT_DIR/lib.sh"

require_root
dockerd_running || die "Docker daemon is not running."

PURGE=0
[ "${1:-}" = "--purge" ] && PURGE=1

if [ "$PURGE" = "0" ] && [ "${SWITCHYARD_CONFIRMED:-0}" != "1" ] && service_exists dokploy; then
  warn "scripts/dokploy-up.sh can't start Dokploy again after this unless you run it with FORCE=1.
That keeps your projects, settings and stored data, but you then have to deploy every app and
database again. Until you do, they're stopped or their links don't work."
  if [ -t 0 ]; then
    read -r -p "Stop the stack anyway? [y/N] " answer
    case "$answer" in
      [yY]|[yY][eE][sS]) ;;
      *) log "Nothing changed."; exit 0 ;;
    esac
  fi
fi

log "Removing Dokploy services and Traefik..."
docker service rm dokploy dokploy-postgres dokploy-redis 2>/dev/null || true
docker service rm dokploy-traefik >/dev/null 2>&1 || true # Dokploy's proxy was a service until 2025.
docker service rm switchyard-key >/dev/null 2>&1 || true # Left when dokploy-up.sh was killed. It holds a secret.
docker rm -f dokploy-traefik 2>/dev/null || true
docker rm -f switchyard-http-logs 2>/dev/null || true

# The Switchyard metrics store (its data volume survives unless --purge).
log "Removing the Switchyard metrics store..."
docker service rm switchyard-metrics 2>/dev/null || true

# Swarm removes services asynchronously. Until their containers are gone, they
# hold data that --purge deletes, and port 3000, which the next `up` needs.
tasks_drained() {
  local services containers service
  services=$(docker service ls --format '{{.Name}}' 2>/dev/null) || services="" # No Swarm, no services.
  for service in $services; do
    case "$service" in
      dokploy|dokploy-postgres|dokploy-redis|dokploy-traefik|switchyard-metrics|switchyard-key) return 1 ;;
    esac
  done
  for service in dokploy dokploy-postgres dokploy-redis dokploy-traefik switchyard-metrics switchyard-key; do
    containers=$(docker ps -a -q --filter "label=com.docker.swarm.service.name=$service" 2>/dev/null) || return 1
    [ -z "$containers" ] || return 1
  done
  return 0
}

log "Waiting until they have stopped (up to 60 seconds)..."
for attempt in $(seq 1 30); do
  tasks_drained && break
  [ "$attempt" != "30" ] || die "Dokploy didn't stop. No data was deleted. Try again."
  sleep 2
done

if [ "$PURGE" = "1" ]; then
  # Match core/network-workloads.ts: busy endpoints alone do not establish
  # workload ownership. Exact control-plane names/labels are the only exclusions.
  network_has_workloads() {
    local network_id containers services name service targets target
    network_id=$(docker network inspect dokploy-network --format '{{.Id}}') || return 2
    [ -n "$network_id" ] || return 2
    containers=$(docker ps --all --filter network=dokploy-network --format '{{.Names}}\t{{.Label "com.docker.swarm.service.name"}}') || return 2
    while IFS=$'\t' read -r name service; do
      [ -n "$name" ] || continue
      case "$name" in switchyard|switchyard-traefik|dokploy-traefik) continue ;; esac
      case "$service" in dokploy|dokploy-postgres|dokploy-redis|switchyard-metrics) continue ;; esac
      return 0
    done <<< "$containers"
    # Include attachments from workload services running on other Swarm nodes.
    services=$(docker service ls --format '{{.Name}}') || return 2
    for service in $services; do
      case "$service" in dokploy|dokploy-postgres|dokploy-redis|switchyard-metrics) continue ;; esac
      targets=$(docker service inspect "$service" --format '{{range .Spec.TaskTemplate.Networks}}{{println .Target}}{{end}}') || return 2
      for target in $targets; do
        [ "$target" != "$network_id" ] && [ "$target" != "dokploy-network" ] || return 0
      done
    done
    return 1
  }

  remove_resource() {
    local kind="$1" name="$2" attempt output
    for attempt in $(seq 1 10); do
      if output=$(docker "$kind" rm "$name" 2>&1); then return 0; fi
      case "$output" in
        *"in use"*|*"active endpoints"*)
          [ "$attempt" = "10" ] || { sleep 2; continue; }
          ;;
      esac
      # Absence is success. The final inventory also catches other failures.
      return 0
    done
  }

  warn "Purging network, secrets, and data volumes..."
  remove_resource network dokploy-network
  # The names with "-auth-" and "-database" are from older versions of Dokploy.
  for name in dokploy_postgres_password dokploy_auth_secret dokploy-auth-secret; do
    remove_resource secret "$name"
  done
  rm -f /etc/switchyard/dokploy-auth-secret # Left when dokploy-up.sh was cut off while it installed Dokploy again.
  for name in dokploy dokploy-postgres dokploy-postgres-database dokploy-redis switchyard-metrics; do
    remove_resource volume "$name"
  done

  failed=0
  for kind in network secret volume; do
    if ! resources=$(docker "$kind" ls --format '{{.Name}}' 2>&1); then
      case "$resources" in *'Use "docker swarm init"'*) continue ;; esac # Without a Swarm, there are no secrets.
      warn "Could not verify $kind removal: $resources"
      failed=1
      continue
    fi
    for name in $resources; do
      if [ "$kind:$name" = "network:dokploy-network" ] && network_has_workloads; then
        log "Keeping dokploy-network: it still has attached workloads."
        continue
      fi
      case "$kind:$name" in
        network:dokploy-network|secret:dokploy_postgres_password|secret:dokploy[_-]auth[_-]secret|\
        volume:dokploy|volume:dokploy-postgres|volume:dokploy-postgres-database|volume:dokploy-redis|volume:switchyard-metrics)
          warn "Still present: $kind $name"
          failed=1
          ;;
      esac
    done
  done
  [ "$failed" = "0" ] || die "Purge incomplete. Release resources still in use, then retry with --purge."
  # A surviving database may still need keys saved by an earlier up --force.
  rm -f /etc/dokploy/encryption.key
fi

ok "Dokploy stack stopped."

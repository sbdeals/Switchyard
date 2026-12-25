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
#         DOKPLOY_VERSION  override the pinned Dokploy image tag
#         FORCE=1          reinstall even when leftover Dokploy data volumes exist
#         SWITCHYARD_HTTP_LOGS=0  skip HTTP logging convergence for this invocation
#         SWITCHYARD_SKIP_TRAEFIK=1  don't start Traefik if it's missing

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib.sh
. "$SCRIPT_DIR/lib.sh"

NO_HTTP_LOGS="HTTP logs are off for now (see above). Everything else goes on."
# The installer deletes Dokploy's secret from Docker before it stores it again. Until the new
# Dokploy has it, this copy is there for the next run. Only root can read it.
SECRET_COPY="/etc/switchyard/dokploy-auth-secret"

# Only Dokploy's installer starts Traefik, near its end. So there is none after an install that was
# cut off, or that couldn't download it. Cut off while it started, or stopped by hand, it stays down.
ensure_traefik() {
  local state
  state="$(docker container inspect dokploy-traefik --format '{{.State.Status}}' 2>/dev/null)" || state=none
  case "$state" in none | created | exited) traefik_wanted || return 0 ;; *) return 0 ;; esac
  log "Starting Traefik, which serves your sites..."
  if [ "$state" != none ]; then
    docker start dokploy-traefik >/dev/null || warn "It didn't start (see above)."
    return 0
  fi
  # Dokploy writes its settings when it starts. Without them, Docker would make a directory there.
  for _ in $(seq 1 80); do
    if [ -f /etc/dokploy/traefik/traefik.yml ] || wait_dokploy_healthy 1; then break; fi
  done
  if [ ! -f /etc/dokploy/traefik/traefik.yml ]; then
    warn "It has no settings yet. Dokploy writes them when it starts: 'docker service update --force dokploy' restarts it. Then run this again."
    return 0
  fi
  # As in Dokploy's installer.
  docker run -d --name dokploy-traefik --restart always --network dokploy-network \
    -v /etc/dokploy/traefik/traefik.yml:/etc/traefik/traefik.yml \
    -v /etc/dokploy/traefik/dynamic:/etc/dokploy/traefik/dynamic \
    -v /var/run/docker.sock:/var/run/docker.sock:ro \
    -p 80:80/tcp -p 443:443/tcp -p 443:443/udp traefik:v3.8.0 >/dev/null && return 0
  docker rm -f dokploy-traefik >/dev/null 2>&1 || true # The next run tries again.
  warn "It didn't start (see above)."
}

require_root
ensure_docker

if service_exists dokploy; then
  ok "Dokploy is already deployed."
  rm -f "$SECRET_COPY"
  ensure_traefik
  # Converge the Traefik metrics config so existing installs pick it up too.
  converge_traefik_metrics
  bash "$SCRIPT_DIR/http-logs.sh" "$@" || warn "$NO_HTTP_LOGS"
  # Via bash, not direct exec: the npm-bundled copy of these scripts has no
  # execute bit (packed on Windows, where the bit doesn't exist).
  exec bash "$SCRIPT_DIR/dokploy-status.sh"
fi

ADVERTISE_ADDR="$(detect_advertise_addr)"
[ -n "$ADVERTISE_ADDR" ] || die "Could not detect an advertise address; set ADVERTISE_ADDR."
log "Using Swarm advertise address: $ADVERTISE_ADDR"

# Keep the default in sync with cli/src/platform/docker-desktop.ts.
export DOKPLOY_VERSION="${DOKPLOY_VERSION:-v0.32.0}"
DOKPLOY_IMAGE="dokploy/dokploy:$DOKPLOY_VERSION"

# Dokploy signs people in with its auth secret, and encrypts the variables and
# passwords it stores with a key made from it. The installer makes a new secret,
# so fetch the old one for it. Swarm shows a secret only to a service: a
# short-lived one hands it over. It also adds the key to
# /etc/dokploy/encryption.key, where Dokploy looks for older keys, in case the
# installer can't be given the secret one day.
auth_secret=""
keep_auth_secret() {
  local secrets="" secret dir state=""
  local lost="Without it, the variables and passwords Dokploy has stored can't be read, so nothing was changed.
To go on without them, run 'docker swarm leave --force' first. That deletes the secret for good."
  if [ "$(docker info --format '{{.Swarm.LocalNodeState}}')" != inactive ]; then
    secrets="$(docker secret ls --format '{{.Name}}')" || die "Docker can't show Dokploy's secret (see above). $lost"
  fi
  # Dokploy's own security update for older installs writes the name with hyphens.
  # If both exist, that one isn't used any more.
  if ! secret="$(grep -x dokploy_auth_secret <<<"$secrets" || grep -x dokploy-auth-secret <<<"$secrets")"; then
    if [ -s "$SECRET_COPY" ]; then
      log "Using the copy of Dokploy's secret that an earlier run saved..."
      auth_secret="$(cat "$SECRET_COPY")"
      return 0
    fi
    warn "Dokploy's old secret isn't on this machine. If variables look like \"enc:v1:...\" afterwards, enter them again.
If two-factor sign-in keeps you out: https://github.com/sbdeals/Switchyard/blob/main/docs/troubleshooting.md"
    return 0
  fi
  log "Keeping Dokploy's secret, for sign-ins and the variables and passwords it has stored..."
  docker pull "$DOKPLOY_IMAGE" || docker image inspect "$DOKPLOY_IMAGE" >/dev/null 2>&1 \
    || die "Couldn't download Dokploy, so nothing was changed. Try again later."
  mkdir -p /etc/dokploy
  dir="$(mktemp -d /etc/dokploy/.keep-XXXXXX)"
  # shellcheck disable=SC2064 # The folder's name is known now.
  trap "trap '' INT; docker service rm switchyard-key >/dev/null 2>&1 || true; rm -rf '$dir'" EXIT
  docker service rm switchyard-key >/dev/null 2>&1 || true
  # shellcheck disable=SC2016 # The script is JavaScript.
  if docker service create --detach --quiet --name switchyard-key --restart-condition none \
    --constraint "node.id==$(docker info --format '{{.Swarm.NodeID}}')" \
    --secret "source=$secret,target=dokploy_auth_secret" \
    --mount type=bind,source=/etc/dokploy,target=/etc/dokploy \
    "$DOKPLOY_IMAGE" node -e '
      const { createHmac } = require("node:crypto");
      const { existsSync, readFileSync, writeFileSync } = require("node:fs");
      const secret = readFileSync("/run/secrets/dokploy_auth_secret", "utf8").trim();
      writeFileSync(`${process.argv[1]}/auth-secret`, secret);
      const file = "/etc/dokploy/encryption.key";
      const key = createHmac("sha256", secret).update("dokploy:db-encryption:v1").digest("hex");
      const keys = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
      writeFileSync(file, [...new Set([...keys, key])].join("\n") + "\n", { mode: 0o600 });
    ' "$dir" >/dev/null
  then
    for _ in $(seq 1 60); do
      state="$(docker service ps switchyard-key --no-trunc --format '{{.CurrentState}} {{.Error}}' 2>/dev/null || true)"
      case "$state" in Complete*|Failed*|Rejected*) break ;; esac
      sleep 2
    done
  fi
  case "$state" in
    Complete*) auth_secret="$(cat "$dir/auth-secret")" ;;
    *) die "Couldn't fetch Dokploy's secret${state:+ ($state)}. $lost" ;;
  esac
  docker service rm switchyard-key >/dev/null 2>&1 || true
  rm -rf "$dir"
  trap - EXIT
}

# Re-install trap: the installer runs `docker swarm leave --force`, which removes
# the service of every app and database Dokploy has deployed, along with the
# Swarm secrets. Docker *volumes* survive, and the installer gives a leftover
# dokploy-postgres volume the new password, so projects and settings come back.
# The apps don't, and Compose stacks keep running without a working link. Refuse
# to walk into that unless the caller explicitly opts in.
# Up to version 0.25, Dokploy called the volume dokploy-postgres-database.
has_volume() { docker volume inspect "$1" >/dev/null 2>&1; }
if has_volume dokploy-postgres || has_volume dokploy-postgres-database; then
  [ "${FORCE:-0}" = "1" ] || die "Found Dokploy's data from an earlier install (the dokploy-postgres volume).
FORCE=1 installs Dokploy again. It keeps your projects, settings and stored data, but you
then have to deploy every app and database again.
To delete Dokploy's data and start fresh: scripts/dokploy-down.sh --purge"
  keep_auth_secret
  # A copy that was cut off, by a power cut for example, still has this file in it, or nothing at all.
  # Only in a plain volume: one on another disk looks empty as long as no container uses it.
  if has_volume dokploy-postgres && has_volume dokploy-postgres-database; then
    copy="$(docker volume inspect --format '{{if and (eq .Driver "local") (not .Options)}}{{.Mountpoint}}{{end}}' dokploy-postgres)"
    if [ -n "$copy" ] && { [ -e "$copy/.copying" ] || [ -n "$(find "$copy" -maxdepth 0 -empty 2>/dev/null)" ]; }; then
      docker volume rm dokploy-postgres >/dev/null
    fi
  fi
  if ! has_volume dokploy-postgres; then
    log "Copying Dokploy's database to the volume that the installer uses..."
    [ -z "$(docker ps --quiet --filter volume=dokploy-postgres-database)" ] \
      || die "It's still running, so nothing was changed. Stop it first: scripts/dokploy-down.sh"
    # shellcheck disable=SC2016 # The container's shell expands it.
    docker run --rm --network none --entrypoint sh \
      -v dokploy-postgres-database:/from:ro -v dokploy-postgres:/to "$DOKPLOY_IMAGE" \
      -c '[ -z "$(ls -A /to/)" ] || exit 1
        touch /to/.copying && cp -a /from/. /to/ && sync && rm /to/.copying && exit
        find /to/ -mindepth 1 ! -path /to/.copying -delete && rm /to/.copying
        exit 1' \
      || die "Couldn't copy it, so nothing was changed."
  elif has_volume dokploy-postgres-database; then
    warn "There's also the database of an older Dokploy, in the volume dokploy-postgres-database. It isn't used. Missing projects may be in there."
  fi
  # Still here if the Swarm went away without dokploy-down.sh. The installer can't replace it.
  docker rm -f dokploy-traefik >/dev/null 2>&1 || true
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
# Exporting DOKPLOY_VERSION also bypasses the installer's version detection.
# A proxy blocking its github.com redirect can turn the image tag into a URL.
tmp="$(mktemp)"
curl -fsSL https://dokploy.com/install.sh -o "$tmp"
if [ -n "$auth_secret" ]; then
  # shellcheck disable=SC2016 # The installer expands it.
  sed -i 's/AUTH_SECRET=\$(openssl rand -hex 32)/AUTH_SECRET=${OLD_AUTH_SECRET}/' "$tmp"
  grep -q 'OLD_AUTH_SECRET' "$tmp" \
    || warn "Dokploy will make a new secret. Variables stay readable, but two-factor sign-in has to be set up again."
  (umask 077 && mkdir -p "$(dirname "$SECRET_COPY")" && printf '%s' "$auth_secret" >"$SECRET_COPY" && sync "$SECRET_COPY") \
    || die "Couldn't save a copy of Dokploy's secret (see above), so nothing was installed. Is the disk full?"
fi
OLD_AUTH_SECRET="$auth_secret" \
ADVERTISE_ADDR="$ADVERTISE_ADDR" \
container=lxc \
  bash "$tmp"
rm -f "$tmp"

# The installer prints "Congratulations" even when service creation failed, so
# verify the service actually exists before waiting on its health.
service_exists dokploy \
  || die "The installer finished but the 'dokploy' service was not created. Check the installer output above."
rm -f "$SECRET_COPY"

log "Waiting for the Dokploy app to become healthy..."
if wait_dokploy_healthy 80 && wait_dokploy_http 40; then
  ok "Dokploy is healthy and serving HTTP."
else
  warn "Dokploy is not serving HTTP yet; check 'scripts/dokploy-status.sh' and the service logs."
fi

ensure_traefik
# Turn on Traefik Prometheus metrics for the dashboard's HTTP panels (safe
# no-op until Dokploy has generated traefik.yml).
converge_traefik_metrics
bash "$SCRIPT_DIR/http-logs.sh" "$@" || warn "$NO_HTTP_LOGS"

exec bash "$SCRIPT_DIR/dokploy-status.sh"

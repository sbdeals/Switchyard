#!/usr/bin/env bash
# Runs inside the Ubuntu 24.04 guest during bake. Idempotent enough to retry.
set -euo pipefail

log()  { printf '\033[0;34m[guest-setup]\033[0m %s\n' "$*"; }
ok()   { printf '\033[0;32m[guest-setup]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[guest-setup]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[0;31m[guest-setup]\033[0m %s\n' "$*" >&2; exit 1; }

export DEBIAN_FRONTEND=noninteractive
export NEEDRESTART_MODE=a
export NEEDRESTART_SUSPEND=1

log "Kernel $(uname -r)"

log "Loading vxlan and ip_vs (required for Docker Swarm overlay + VIP)"
if ! sudo modprobe vxlan; then
  die "modprobe vxlan failed — this guest kernel cannot run Swarm overlay networking"
fi
if ! sudo modprobe ip_vs; then
  die "modprobe ip_vs failed — this guest kernel cannot run Swarm IPVS VIPs"
fi
lsmod | grep -E '^(vxlan|ip_vs)' || true
ok "vxlan and ip_vs loaded"

wait_docker() {
  local i
  for i in $(seq 1 60); do
    if sudo docker info >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

if command -v docker >/dev/null 2>&1 && wait_docker; then
  ok "Docker already installed: $(sudo docker --version 2>/dev/null || echo present)"
else
  log "Installing Docker Engine (get.docker.com)"
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker ubuntu || true
  sudo systemctl enable --now docker
  wait_docker || die "Docker daemon did not become ready after install"
  ok "Docker installed: $(sudo docker --version)"
fi

# Shared-egress Cloud Agent IPs hit Docker Hub anonymous pull limits. Mirror
# the same pull-through cache the host scripts use.
if [[ ! -f /etc/docker/daemon.json ]] || ! grep -q 'mirror.gcr.io' /etc/docker/daemon.json 2>/dev/null; then
  log "Configuring Docker Hub pull-through mirror (https://mirror.gcr.io)"
  sudo mkdir -p /etc/docker
  if [[ -f /etc/docker/daemon.json ]]; then
    tmp="$(mktemp)"
    python3 - <<'PY' | sudo tee "$tmp" >/dev/null
import json
from pathlib import Path
p = Path("/etc/docker/daemon.json")
try:
    data = json.loads(p.read_text())
except Exception:
    data = {}
mirrors = data.get("registry-mirrors") or []
if "https://mirror.gcr.io" not in mirrors:
    mirrors.append("https://mirror.gcr.io")
data["registry-mirrors"] = mirrors
print(json.dumps(data, indent=2))
PY
    sudo mv "$tmp" /etc/docker/daemon.json
  else
    sudo tee /etc/docker/daemon.json >/dev/null <<'EOF'
{
  "registry-mirrors": ["https://mirror.gcr.io"]
}
EOF
  fi
  sudo systemctl restart docker
  log "Waiting 40s after Docker restart (Dokploy sign-in 429s after dockerd bounce)"
  sleep 40
  wait_docker || die "Docker daemon did not return after mirror config restart"
fi

wait_docker || die "Docker daemon is not ready"

service_ready() {
  local name="$1"
  sudo docker service ls --format '{{.Name}} {{.Replicas}}' 2>/dev/null \
    | grep -E "^${name}[[:space:]]" \
    | grep -Eq '[1-9][0-9]*/[1-9]'
}

wait_for_dokploy_services() {
  local i
  for i in $(seq 1 45); do
    if service_ready dokploy && service_ready dokploy-postgres; then
      return 0
    fi
    sleep 2
  done
  return 1
}

dokploy_already_installed() {
  sudo docker service ls --format '{{.Name}}' 2>/dev/null | grep -qx dokploy \
    || sudo docker ps -a --format '{{.Names}}' 2>/dev/null | grep -q dokploy-traefik \
    || curl -fsS -o /dev/null --max-time 3 http://127.0.0.1:3000 2>/dev/null
}

if dokploy_already_installed; then
  log "Dokploy already present — waiting for swarm services after boot"
  wait_for_dokploy_services || die "Dokploy is installed but services did not become ready"
  ok "Dokploy services already present"
else
  log "Installing Dokploy (https://dokploy.com/install.sh)"
  curl -sSL https://dokploy.com/install.sh | sudo sh
  log "Waiting 40s after Dokploy installer (Docker often restarts; avoids sign-in 429s)"
  sleep 40
  wait_docker || die "Docker daemon did not return after Dokploy install"
fi

log "Waiting for dokploy and dokploy-postgres replicas"
ready=0
for i in $(seq 1 90); do
  if service_ready dokploy && service_ready dokploy-postgres; then
    ready=1
    break
  fi
  sleep 2
done
if [[ "$ready" != 1 ]]; then
  sudo docker service ls || true
  die "Dokploy services did not become ready"
fi
ok "Dokploy swarm services are up"
sudo docker service ls

log "Waiting for Dokploy HTTP on localhost:3000"
http_ok=0
for i in $(seq 1 60); do
  if curl -fsS -o /dev/null --max-time 3 http://127.0.0.1:3000 2>/dev/null \
    || curl -sS -o /dev/null --max-time 3 -w '%{http_code}' http://127.0.0.1:3000 2>/dev/null | grep -Eq '^[23]'; then
    http_ok=1
    break
  fi
  sleep 2
done
[[ "$http_ok" == 1 ]] || die "Dokploy did not serve HTTP on localhost:3000"
ok "Dokploy is serving HTTP on :3000"
log "Waiting 45s for Dokploy to finish warming (sign-up/sign-in 429s and timeouts right after start)"
sleep 45

ADMIN_EMAIL="admin@switchyard.local"
ADMIN_PASSWORD='SwitchyardVmTest1!'
ADMIN_NAME="Admin"

dokploy_base="http://localhost:3000"
COOKIE_JAR=/tmp/sy-dokploy.cj

dokploy_curl() {
  curl -sS -c "$COOKIE_JAR" -b "$COOKIE_JAR" \
    -H 'Content-Type: application/json' \
    -H "Origin: ${dokploy_base}" \
    "$@"
}

# Dokploy 0.31+ stores the first user without instanceOwnerId/org if sign-up is
# interrupted. project.all then 401s even though sign-in works. Promote the
# user and create the org so Switchyard deep health can succeed.
ensure_dokploy_org() {
  local code
  code="$(dokploy_curl -o /tmp/sy-proj.body -w '%{http_code}' --max-time 20 \
    "${dokploy_base}/api/project.all")" || code="000"
  if [[ "$code" == "200" ]]; then
    ok "Dokploy project.all is authorized"
    return 0
  fi
  warn "project.all HTTP ${code}; completing instance owner + organization"

  local pg_cid user_id
  pg_cid="$(sudo docker ps -qf name=dokploy-postgres | head -n1)"
  [[ -n "$pg_cid" ]] || die "dokploy-postgres container not found"
  user_id="$(sudo docker exec "$pg_cid" psql -U dokploy -d dokploy -tAc \
    "SELECT id FROM \"user\" WHERE email='${ADMIN_EMAIL}' LIMIT 1")"
  [[ -n "$user_id" ]] || die "Dokploy user ${ADMIN_EMAIL} not found in postgres"
  sudo docker exec "$pg_cid" psql -U dokploy -d dokploy -c \
    "UPDATE \"webServerSettings\" SET \"instanceOwnerId\"='${user_id}' WHERE COALESCE(\"instanceOwnerId\",'')='';" >/dev/null

  code="$(dokploy_curl -o /tmp/sy-org.body -w '%{http_code}' --max-time 30 \
    -X POST "${dokploy_base}/api/organization.create" \
    -d '{"name":"Switchyard"}')" || code="000"
  if [[ "$code" != "200" && "$code" != "201" ]]; then
    local org_body
    org_body="$(head -c 240 /tmp/sy-org.body 2>/dev/null || true)"
    if ! echo "$org_body" | grep -Eiq 'already|exists|unique'; then
      warn "organization.create HTTP ${code}: ${org_body}"
    fi
  fi

  code="$(dokploy_curl -o /tmp/sy-proj.body -w '%{http_code}' --max-time 20 \
    "${dokploy_base}/api/project.all")" || code="000"
  [[ "$code" == "200" ]] || die "project.all still HTTP ${code} after org repair: $(head -c 200 /tmp/sy-proj.body 2>/dev/null || true)"
  ok "Dokploy organization ready (project.all 200)"
}

ensure_dokploy_admin() {
  local i delay=10
  rm -f "$COOKIE_JAR"
  log "Ensuring Dokploy admin ${ADMIN_EMAIL} (retries 429/timeouts)"
  for i in $(seq 1 12); do
    local code
    # CSRF Origin must match the request host. Use localhost (same as
    # switchyard-cli); 127.0.0.1 + localhost Origin returns INVALID_ORIGIN.
    code="$(dokploy_curl -o /tmp/sy-auth.body -w '%{http_code}' --max-time 120 \
      -X POST "${dokploy_base}/api/auth/sign-in/email" \
      -d "{\"email\":\"${ADMIN_EMAIL}\",\"password\":\"${ADMIN_PASSWORD}\"}")" || code="000"
    if [[ "$code" == "200" ]]; then
      ok "Signed into Dokploy as ${ADMIN_EMAIL}"
      ensure_dokploy_org
      return 0
    fi
    code="$(dokploy_curl -o /tmp/sy-auth.body -w '%{http_code}' --max-time 120 \
      -X POST "${dokploy_base}/api/auth/sign-up/email" \
      -d "{\"name\":\"${ADMIN_NAME}\",\"email\":\"${ADMIN_EMAIL}\",\"password\":\"${ADMIN_PASSWORD}\"}")" || code="000"
    if [[ "$code" == "200" || "$code" == "201" ]]; then
      ok "Created Dokploy admin ${ADMIN_EMAIL}"
      ensure_dokploy_org
      return 0
    fi
    local body
    body="$(head -c 240 /tmp/sy-auth.body 2>/dev/null || true)"
    warn "Dokploy auth attempt ${i}/12 HTTP ${code}: ${body}"
    delay=15
    if echo "$code $body" | grep -Eiq '429|rate.?limit|too many'; then
      delay=45
    fi
    sleep "$delay"
  done
  die "Could not register or sign in the Dokploy admin"
}

node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  local major
  major="$(node --version 2>/dev/null | sed 's/^v//' | cut -d. -f1)"
  [[ "${major:-0}" -ge 20 ]]
}

if node_ok; then
  ok "Node.js already installed: $(node --version)"
else
  log "Installing Node.js 22 (NodeSource)"
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash -
  sudo apt-get install -y nodejs
  node_ok || die "Node.js installation did not produce node >= 20"
  ok "Node.js installed: $(node --version)"
fi

ensure_dokploy_admin

switchyard_up() {
  local attempt=1
  local max=8
  local delay=20
  local logf=/tmp/switchyard-up.log
  while (( attempt <= max )); do
    log "npx switchyard-cli@0.2.0 up --headless (attempt ${attempt}/${max})"
    set +e
    sudo env "PATH=$PATH" npx --yes switchyard-cli@0.2.0 up --headless \
      --email "$ADMIN_EMAIL" \
      --password "$ADMIN_PASSWORD" \
      --admin-name "$ADMIN_NAME" \
      --no-claude \
      >"$logf" 2>&1
    local rc=$?
    set -e
    cat "$logf"
    if [[ $rc -eq 0 ]]; then
      return 0
    fi
    if grep -Eiq '429|too many requests|rate.?limit|ECONNRESET|health check incomplete|did not answer|ECONNREFUSED|stopped answering|aborted due to timeout|timeout' "$logf"; then
      warn "Retryable switchyard-cli failure (rc=$rc); sleeping ${delay}s"
      sleep "$delay"
      if (( delay < 60 )); then
        delay=$((delay + 15))
      fi
      attempt=$((attempt + 1))
      continue
    fi
    die "switchyard-cli up failed with a non-retryable error (rc=$rc)"
  done
  die "switchyard-cli up failed after ${max} attempts"
}

switchyard_up

log "Verifying Switchyard deep health"
health=""
for i in $(seq 1 30); do
  health="$(curl -fsS --max-time 5 'http://127.0.0.1:3001/api/health?deep=1' 2>/dev/null || true)"
  if [[ "$health" == '{"ok":true,"dokploy":true}' ]]; then
    ok "Health: $health"
    exit 0
  fi
  sleep 2
done
die "Switchyard health check failed (last body: ${health:-<empty>})"

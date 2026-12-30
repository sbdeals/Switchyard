#!/usr/bin/env bash
# GitHub-hosted Intel Mac only. Installs Colima from a clean VM, runs
# `switchyard up`, deploys a sample app, and opens the printed link from this
# host. Does not rewrite the URL, follow a redirect onto :443, or point curl at
# a different host. Apple silicon GitHub runners are themselves VMs and cannot
# start Colima.
set -euo pipefail
[[ "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${RUNNER_OS:-}" == macOS ]] || exit 1
[[ "$(uname -m)" == x86_64 ]] || {
  echo "::error::Colima on GitHub needs macos-15-intel (or macos-26-intel). This runner is $(uname -m); Apple silicon GitHub runners cannot nest a Linux VM."
  sysctl kern.hv_support || true
  exit 1
}

ROOT=${GITHUB_WORKSPACE:?}
TMP=${RUNNER_TEMP:?}
export SWITCHYARD_CONFIG="$TMP/switchyard.json"
CLI_TGZ="$TMP/cli.tgz"
SAMPLE="$TMP/sample-app"
DEPLOY_LOG="$TMP/deploy.out"
APP_BODY="$TMP/app.body"
APP_HDR="$TMP/app.headers"
TAG=server-test

on_err() {
  # Subshell so `set +e` cannot turn the rest of this script into a false green.
  # Run 52662776648 printed "succeeded" after *.localhost failed to resolve.
  echo "::group::Colima diagnostics"
  (
    set +e
    uname -a
    sysctl kern.hv_support
    colima status
    docker context show
    docker info
    docker service ls
    docker service inspect dokploy --format 'spec={{json .Spec.EndpointSpec.Ports}} endpoint={{json .Endpoint.Ports}}'
    docker service ps --no-trunc dokploy
    docker ps --all
    docker logs --tail 60 switchyard
    curl -sS --max-time 5 --dump-header - --output /dev/null http://127.0.0.1:3000/ || true
    curl -sS --max-time 5 --dump-header - --output /dev/null http://127.0.0.1:3001/api/health || true
  )
  echo "::endgroup::"
  exit 1
}
trap on_err ERR

start_colima() {
  colima start --cpu 3 --memory 6 --disk 10 --runtime docker
  local attempt=1
  while [[ $attempt -le 15 ]]; do
    docker info >/dev/null 2>&1 && return 0
    sleep 2
    attempt=$((attempt + 1))
  done
  echo "::error::Docker did not answer after Colima start"
  return 1
}

# Keep in sync with DEFAULT_DOKPLOY_VERSION in cli/src/platform/docker-desktop.ts.
pull_control_plane_images() {
  echo "Pulling Dokploy images before switchyard up so the 10-minute converge wait is not spent on first pulls"
  local image
  for image in "dokploy/dokploy:${DOKPLOY_VERSION:-v0.32.0}" postgres:16 redis:7 alpine:latest nginx:alpine; do
    docker pull "$image"
  done
}

docker_answers() {
  docker info >/dev/null 2>&1
}

echo "runner $(uname -m) $(sw_vers -productVersion) hv=$(sysctl -n kern.hv_support 2>/dev/null || echo unknown)"

# Homebrew stopped publishing Intel Mac bottles in Sep 2026. `brew install qemu`
# then compiles cmake/openssl from source and the 50-minute step dies before
# Colima starts (see runs 52654625483 and 52654760152). Pin brew + homebrew/core
# to the last commit that still has the Intel qemu 11.1.0 bottle, as lima-vm/lima#6000.
export HOMEBREW_NO_INSTALL_FROM_API=1
export HOMEBREW_NO_AUTO_UPDATE=1
export HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1
BREW_VERSION=7.0.19
BREW_CORE_COMMIT=4851c1f19466880a685aafb3241e4b20328a0c72
BREW_REPO="$(brew --repository)"
git -C "$BREW_REPO" fetch -q --depth 1 https://github.com/Homebrew/brew "refs/tags/${BREW_VERSION}:refs/tags/${BREW_VERSION}"
git -C "$BREW_REPO" checkout -q "refs/tags/${BREW_VERSION}"
TAP_DIR="${BREW_REPO}/Library/Taps/homebrew/homebrew-core"
rm -rf "$TAP_DIR"
mkdir -p "$TAP_DIR"
git -C "$TAP_DIR" init -q
git -C "$TAP_DIR" remote add origin https://github.com/Homebrew/homebrew-core
git -C "$TAP_DIR" fetch -q --depth=1 origin "$BREW_CORE_COMMIT"
git -C "$TAP_DIR" checkout -q -B master FETCH_HEAD
echo "brew $(brew --version | head -n 1); homebrew/core $(git -C "$TAP_DIR" log -1 --format='%h %cs')"
echo "Pouring Colima, Docker CLI, and QEMU from pinned Intel bottles"
brew install colima docker qemu
command -v colima
command -v docker
command -v qemu-system-x86_64
colima version
docker --version

# Host compile first so Colima's VM is not competing for RAM during Next.js.
echo "Building this checkout's dashboard on the Mac"
(cd "$ROOT/dashboard" && npm ci && npm run build)

echo "Packing this checkout's CLI"
(cd "$ROOT/cli" && npm ci && npm pack --pack-destination "$TMP")
mv "$TMP"/switchyard-cli-*.tgz "$CLI_TGZ"

python3 - "$SWITCHYARD_CONFIG" "$TAG" <<'PY'
import json, secrets, sys
from pathlib import Path
path, tag = Path(sys.argv[1]), sys.argv[2]
path.write_text(json.dumps({
  "imageTag": tag,
  "adminEmail": "ci-colima@example.com",
  "adminPassword": f"Ci-Colima-{secrets.token_hex(8)}-Aa1",
}, indent=2) + "\n")
path.chmod(0o600)
PY

mkdir -p "$SAMPLE"
cat > "$SAMPLE/index.html" <<'HTML'
<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Colima sample</title></head>
<body>
  <h1>Colima sample app</h1>
  <p>Deployed by server-test on Colima.</p>
</body>
</html>
HTML
cat > "$SAMPLE/Dockerfile" <<'DF'
FROM nginx:alpine
COPY index.html /usr/share/nginx/html/index.html
EXPOSE 80
DF

# The last stage of dashboard/Dockerfile, filled from the Mac build. GitHub's
# Intel Mac has 14 GB; compiling Next inside Colima's disk would crowd out Dokploy.
mkdir -p "$TMP/dashboard-image/.next"
cp -R "$ROOT/dashboard/.next/standalone/." "$TMP/dashboard-image/"
cp -R "$ROOT/dashboard/.next/static" "$TMP/dashboard-image/.next/static"
cp -R "$ROOT/dashboard/public" "$TMP/dashboard-image/public"
cat > "$TMP/dashboard-image/Dockerfile" <<'DF'
FROM node:22-alpine
WORKDIR /app
RUN apk add --no-cache wget
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3001 HOSTNAME=0.0.0.0
ARG SWITCHYARD_VERSION=server-test
ENV SWITCHYARD_VERSION=$SWITCHYARD_VERSION
COPY . .
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3001/api/health || exit 1
CMD ["node", "server.js"]
DF

load_dashboard_image() {
  echo "Loading this checkout's dashboard image"
  docker build --build-arg SWITCHYARD_VERSION="$TAG" --tag "ghcr.io/sbdeals/switchyard:$TAG" "$TMP/dashboard-image"
}

echo "Starting Colima from a clean VM"
colima delete --force || true
start_colima
docker version
docker info
colima status
load_dashboard_image
pull_control_plane_images

sy() { npx --yes --package "$CLI_TGZ" switchyard "$@"; }

echo "==== switchyard up (clean Colima) ===="
# `trap ERR` still runs under `set +e`. Drop it so a first-up timeout can retry.
# PR run 52669476629 died here with dokploy still Starting; the retry never ran.
trap '' ERR
set +e
sy up --headless --yes --tag "$TAG"
up_status=$?
set -e
trap on_err ERR
if [[ $up_status -ne 0 ]]; then
  if docker_answers; then
    echo "switchyard up failed while Docker still answers; retrying up without wiping Colima"
    echo "==== switchyard up (retry, keep VM) ===="
    sy up --headless --yes --tag "$TAG"
  else
    echo "switchyard up failed; deleting Colima and retrying once (Docker socket can vanish on this runner)"
    colima delete --force || true
    start_colima
    load_dashboard_image
    pull_control_plane_images
    echo "==== switchyard up (retry) ===="
    sy up --headless --yes --tag "$TAG"
  fi
fi
echo "dokploy ports: $(docker service inspect dokploy --format '{{json .Endpoint.Ports}}')"
curl -sS --fail --max-time 8 --output /dev/null --write-out 'dokploy_http:%{http_code}\n' http://127.0.0.1:3000/
curl -sS --fail --max-time 8 --output /dev/null --write-out 'dashboard_http:%{http_code}\n' http://127.0.0.1:3001/api/health

echo "==== local-ingress up ===="
sy local-ingress up

echo "==== switchyard deploy ===="
sy deploy "$SAMPLE" --domain --builder dockerfile | tee "$DEPLOY_LOG"

URL=$(python3 - "$DEPLOY_LOG" <<'PY'
import re, sys
from pathlib import Path
text = Path(sys.argv[1]).read_text(errors="replace")
text = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", text)
matches = re.findall(r"^URL: (\S+)", text, re.M)
if not matches:
    raise SystemExit("The deploy did not print a URL: line.")
print(matches[-1])
PY
)
echo "printed_url=$URL"

# GitHub's Intel Mac image does not implement RFC 6761 *.localhost (getaddrinfo
# returns EAI_NONAME). A real Mac does. Map only the printed hostname so the
# job still opens that URL, with that Host header, and does not rewrite it.
HOST=$(python3 -c 'from urllib.parse import urlparse; import sys; print(urlparse(sys.argv[1]).hostname or "")' "$URL")
[[ "$HOST" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.localhost$ ]] || {
  echo "::error::Printed URL host is not a single .localhost label: $HOST"
  exit 1
}
if ! python3 -c 'import socket, sys; socket.getaddrinfo(sys.argv[1], None)' "$HOST"; then
  echo "GitHub Intel Mac does not resolve *.localhost; adding $HOST to /etc/hosts"
  echo "127.0.0.1 $HOST" | sudo tee -a /etc/hosts >/dev/null
fi

echo "==== open the printed link from the Mac host ===="
# http.client does not follow redirects. The Host and address come from the
# printed URL; nothing is rewritten onto loopback or another port.
python3 - "$URL" "$APP_BODY" "$APP_HDR" <<'PY'
import http.client, ssl, sys, time
from urllib.parse import urlparse

url, body_path, hdr_path = sys.argv[1], sys.argv[2], sys.argv[3]
expected = "Colima sample app"
parsed = urlparse(url)
if parsed.scheme not in ("http", "https") or not parsed.hostname:
    raise SystemExit(f"Printed link is not an http(s) URL: {url}")
port = parsed.port or (443 if parsed.scheme == "https" else 80)
path = parsed.path or "/"
if parsed.query:
    path += "?" + parsed.query
deadline = time.time() + 120
last = "no response"

while time.time() < deadline:
    try:
        if parsed.scheme == "https":
            conn = http.client.HTTPSConnection(parsed.hostname, port, timeout=15, context=ssl.create_default_context())
        else:
            conn = http.client.HTTPConnection(parsed.hostname, port, timeout=15)
        conn.request("GET", path, headers={"Host": parsed.netloc, "User-Agent": "switchyard-colima-ci"})
        response = conn.getresponse()
        status = response.status
        headers = "".join(f"{k}: {v}\n" for k, v in response.getheaders())
        body = response.read()
        conn.close()
    except OSError as error:
        last = f"connection failed: {error}"
        time.sleep(2)
        continue
    text = body.decode("utf-8", "replace")
    open(body_path, "w", encoding="utf-8").write(text)
    open(hdr_path, "w", encoding="utf-8").write(f"HTTP {status}\n{headers}")
    location = next((v for k, v in (line.split(": ", 1) for line in headers.splitlines() if ": " in line) if k.lower() == "location"), "")
    if 300 <= status < 400:
        raise SystemExit(f"{url} redirected ({status}) to {location or '(no Location)'}. A local Colima link must not send the browser to another port.")
    if 200 <= status < 300 and expected in text:
        print(f"opened {url} -> {status}")
        raise SystemExit(0)
    last = f"HTTP {status}, body {text[:200]!r}"
    if 200 <= status < 300:
        raise SystemExit(f"{url} returned {status} but did not contain {expected!r}. {last}")
    time.sleep(2)
raise SystemExit(f"Waited 120 s, but {url} did not open from this Mac. Last: {last}")
PY

echo "Colima up, deploy and printed link succeeded"

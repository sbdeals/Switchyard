#!/usr/bin/env bash
# On a disposable Ubuntu VM: bash -s -- <git-ref> <run-id> < remote-smoke.sh
set -euo pipefail
exec 3>&1 1>&2  # Reserve stdout for the harness. Keep build logs off the protocol.

ref=${1:-}
run_id=${2:-}
label="switchyard.test-matrix=$run_id"
image="switchyard-matrix-test:$run_id"
work=
armed=false
check=setup
root=()
if (( EUID != 0 )); then root=(sudo -n); fi

emit() { printf 'SY_CHECK\t%s\t%s\n' "$1" "$2" >&3; }
next() { emit PASS "$check"; check=$1; }
engine() { "${root[@]}" docker --host unix:///var/run/docker.sock "$@"; }
containers() { engine ps --all --quiet --no-trunc --filter "label=$label"; }

cleanup() {
  local status=$? failed=0 ids id tagged
  trap - EXIT
  trap '' INT TERM HUP PIPE
  set +e
  if (( status != 0 )); then emit FAIL "$check"; fi
  if $armed; then
    # Discover by label even when docker run failed before returning its ID.
    ids=$(containers) || failed=1
    for id in $ids; do engine rm --force "$id" || failed=1; done
    tagged=$(engine image ls --quiet --filter "label=$label" "$image") || failed=1
    if [[ -n $tagged ]]; then engine image rm "$image" || failed=1; fi
    ids=$(containers) || failed=1
    tagged=$(engine image ls --quiet "$image") || failed=1
    [[ -z $ids && -z $tagged ]] || failed=1
  fi
  if [[ -n $work ]]; then rm -rf -- "$work" || failed=1; fi
  if (( failed )); then emit FAIL cleanup; exit 1; fi
  emit PASS cleanup
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
trap 'exit 141' PIPE

setup() {
  [[ $ref =~ ^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$ && $run_id =~ ^sy-matrix-[a-f0-9]+$ ]]
  work=$(mktemp -d)
  cd "$work"
  local packages=() need_node=false arch release archive
  if [[ $(node --version 2>/dev/null || true) != v22.* ]] || ! command -v npm >/dev/null; then
    need_node=true
    if ! command -v curl >/dev/null; then packages+=(curl); fi
    if ! command -v xz >/dev/null; then packages+=(xz-utils); fi
  fi
  if ! command -v git >/dev/null; then packages+=(git); fi
  if ! command -v docker >/dev/null; then packages+=(docker.io docker-buildx); fi
  if (( ${#packages[@]} )); then
    "${root[@]}" apt-get -o DPkg::Lock::Timeout=120 update
    "${root[@]}" env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=120 \
      install -y --no-install-recommends ca-certificates "${packages[@]}"
  fi
  # Keep Node local to this run. Verify the selected distribution before unpacking.
  if $need_node; then
    case $(uname -m) in
      x86_64) arch=x64 ;;
      aarch64) arch=arm64 ;;
      *) return 1 ;;
    esac
    release=https://nodejs.org/dist/latest-v22.x
    curl --retry 3 -fsS "$release/SHASUMS256.txt" -o SHASUMS256.txt
    archive=$(awk -v suffix="-linux-$arch.tar.xz" '$2 ~ (suffix "$") {print $2}' SHASUMS256.txt)
    [[ $archive =~ ^node-v22\.[0-9]+\.[0-9]+-linux-$arch\.tar\.xz$ ]]
    curl --retry 3 -fsS "$release/$archive" -o "$archive"
    sha256sum --check --ignore-missing SHASUMS256.txt
    tar -xJf "$archive"
    export PATH="$work/${archive%.tar.xz}/bin:$PATH"
  fi
  [[ $(node --version) == v22.* ]]
}

probe() {
  node --input-type=module - "$binding" "$1" "$run_id" <<'JS'
import { setTimeout as sleep } from 'node:timers/promises';
const [address, path, version] = process.argv.slice(2);
const deadline = Date.now() + 60_000;
let response;
while (Date.now() < deadline) {
  try {
    response = await fetch(`http://${address}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
    break;
  } catch { await sleep(1000); }
}
if (response?.status !== 200) throw Error(`${path} did not return HTTP 200`);
const body = await response.text();
const output = JSON.stringify([...response.headers]) + body;
for (const key of ['DOKPLOY_EMAIL', 'DOKPLOY_PASSWORD', 'SWITCHYARD_SESSION_SECRET']) {
  if (output.includes(process.env[key])) throw Error(`${path} exposed a test credential`);
}
if (path === '/api/health') {
  const health = JSON.parse(body);
  if (health.ok !== true || health.version !== version) throw Error('Unexpected dashboard health');
} else if (!body.includes('Sign in to Switchyard')) throw Error('Missing login page');
JS
}

main() {
  setup
  next checkout
  export HOME="$work/home" GIT_TERMINAL_PROMPT=0
  mkdir "$HOME"
  git clone --depth 1 --no-checkout https://github.com/sbdeals/Switchyard.git repo
  cd repo
  git fetch --depth 1 origin "$ref"
  git checkout --detach FETCH_HEAD

  next docker
  engine info >/dev/null || "${root[@]}" systemctl start docker
  engine info >/dev/null
  local existing
  existing=$(containers)
  [[ -z $existing ]]
  existing=$(engine image ls --quiet "$image")
  [[ -z $existing ]]

  next cli-typecheck
  npm --prefix cli ci --no-audit --no-fund
  npm --prefix cli run typecheck
  next cli-test
  npm --prefix cli test

  next dashboard-build
  armed=true
  engine build --label "$label" --build-arg "SWITCHYARD_VERSION=$run_id" --tag "$image" dashboard/
  next dashboard-run
  export DOKPLOY_EMAIL="$run_id@example.invalid" DOKPLOY_PASSWORD="unused-$run_id" SWITCHYARD_SESSION_SECRET="session-$run_id"
  engine run --detach --pull=never --name "$run_id" --label "$label" --publish 127.0.0.1::3001 \
    -e DOKPLOY_URL=http://127.0.0.1:1 -e "DOKPLOY_EMAIL=$DOKPLOY_EMAIL" -e "DOKPLOY_PASSWORD=$DOKPLOY_PASSWORD" \
    -e "SWITCHYARD_SESSION_SECRET=$SWITCHYARD_SESSION_SECRET" "$image"
  binding=$(engine port "$run_id" 3001/tcp)
  [[ $binding =~ ^127\.0\.0\.1:[0-9]+$ ]]
  next health
  probe /api/health
  next login
  probe /login
  emit PASS login
}

main </dev/null

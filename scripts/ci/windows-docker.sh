#!/usr/bin/env bash
# Only for the disposable GitHub-hosted Windows runner.
set -euo pipefail
[[ "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${RUNNER_OS:-}" == Windows ]] || exit 1
set -x
# With IPv6, Windows would also pass on [::1], where nothing answers.
printf '[wsl2]\nkernelCommandLine=ipv6.disable=1\n' > "$USERPROFILE/.wslconfig"
wsl --install --distribution Ubuntu-24.04 --no-launch
wsl --distribution Ubuntu-24.04 --user root -- bash -s <<'END'
set -eux
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -qq --yes docker.io docker-buildx curl > /dev/null
systemctl disable --now docker.socket docker
END
wsl --distribution Ubuntu-24.04 --user root -- bash -s > "$RUNNER_TEMP/dockerd.log" 2>&1 <<'END' &
exec dockerd --host unix:///var/run/docker.sock --host tcp://127.0.0.1:2375 --tls=false
END
for _ in $(seq 60); do docker info > /dev/null 2>&1 && break; sleep 2; done
docker version || { cat "$RUNNER_TEMP/dockerd.log"; exit 1; }

#!/usr/bin/env bash
# Check Dokploy prerequisites and optional coding agents.
#   Usage: scripts/doctor.sh

set -uo pipefail

pass() { printf '\033[0;32m  ok \033[0m %s\n' "$*"; }
fail() { printf '\033[0;31m FAIL\033[0m %s\n' "$*"; }
info() { printf '\033[0;34m info\033[0m %s\n' "$*"; }

echo "== Coding agents =="
check_agent() {
  local version
  if version=$("$1" --version 2>/dev/null); then
    if [[ "$version" =~ [0-9]+\.[0-9]+\.[0-9]+ ]]; then pass "$1: ${BASH_REMATCH[0]}"; else pass "$1"; fi
  else
    info "$1 not installed (npm install -g $2)"
  fi
}
check_agent codex @openai/codex
check_agent claude @anthropic-ai/claude-code
if command -v node >/dev/null 2>&1;   then pass "node: $(node --version)"; else fail "node not installed"; fi

echo "== Host commands used by the launch scripts =="
if command -v curl >/dev/null 2>&1; then pass "curl"; else fail "curl not installed (required to fetch the Dokploy installer)"; fi
if command -v ip >/dev/null 2>&1; then pass "ip (iproute2)"; else info "ip not installed -> advertise address falls back to 'hostname -I'"; fi
if command -v jq >/dev/null 2>&1; then pass "jq"; else info "jq not installed -> can't merge an existing /etc/docker/daemon.json"; fi

echo "== Dokploy / Docker =="
if command -v docker >/dev/null 2>&1; then pass "docker: $(docker --version)"; else fail "docker not installed"; fi
if docker info >/dev/null 2>&1; then
  pass "docker daemon is running"
  if docker info 2>/dev/null | grep "mirror.gcr.io" >/dev/null; then pass "registry mirror configured"; else info "registry mirror not set (Docker Hub rate limits may apply)"; fi
  state=$(docker info 2>/dev/null | awk -F': ' '/Swarm:/{print $2}')
  info "swarm: ${state:-unknown}"
  if docker service inspect dokploy >/dev/null 2>&1; then info "dokploy service registered (run make status to check its containers)"; else info "dokploy not deployed yet (run: make up)"; fi
else
  info "docker daemon not running (run: make up)"
fi

echo "== Kernel quirks handled by these scripts =="
# Capture first to avoid pipefail being poisoned by zcat's non-zero exit on
# /proc/config.gz (it warns about trailing garbage).
ipvs_cfg="$(zcat /proc/config.gz 2>/dev/null | grep 'CONFIG_IP_VS' || true)"
if [[ "$ipvs_cfg" == *=y* ]]; then
  info "IP_VS present -> Swarm VIP routing works (dnsrr still safe)"
else
  info "IP_VS absent -> services use --endpoint-mode dnsrr (handled by these scripts)"
fi

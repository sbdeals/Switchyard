#!/usr/bin/env bash
# Print the host's public/routable IPv4 on
# stdout, or nothing if none can be detected. The switchyard CLI captures this
# and hands it to the dashboard container as SWITCHYARD_HOST_IP, which lets app
# deploys mint an auto-URL (<app>.<ip>.sslip.io, or a Dokploy *.traefik.me host)
# with no manual DNS. Honors explicit $ADVERTISE_ADDR; otherwise cloud public-IP
# metadata takes precedence over the existing interface detection. No root
# required. Metadata calls are read-only and never change Swarm's bind address.
#
# Usage:  bash scripts/host-ip.sh
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib.sh
. "$SCRIPT_DIR/lib.sh"

is_ipv4() {
  local value="$1" octet
  local -a octets
  [[ "$value" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  IFS=. read -r -a octets <<< "$value"
  for octet in "${octets[@]}"; do
    # Canonical IPv4 only: reject malformed metadata and octal-looking inputs.
    [[ "$octet" =~ ^(0|[1-9][0-9]{0,2})$ ]] || return 1
    (( 10#$octet <= 255 )) || return 1
  done
}

metadata_request() {
  # Bypass HTTP proxy environment variables and never follow redirects. Each
  # probe has a one-second budget, including token retrieval on AWS IMDSv2.
  curl --disable --noproxy '*' --connect-timeout 1 --max-time 1 --fail --silent "$@" 2>/dev/null
}

if [ -n "${ADVERTISE_ADDR:-}" ] && is_ipv4 "$ADVERTISE_ADDR"; then
  printf '%s\n' "$ADVERTISE_ADDR"
  exit 0
fi

if command -v curl >/dev/null 2>&1; then
  ip="$(metadata_request -H 'Metadata-Flavor: Google' \
    'http://169.254.169.254/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip' || true)"
  if is_ipv4 "$ip"; then printf '%s\n' "$ip"; exit 0; fi

  # IMDSv2 only: do not downgrade to unauthenticated AWS metadata requests.
  token="$(metadata_request -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' \
    'http://169.254.169.254/latest/api/token' || true)"
  if [ -n "$token" ] && [[ "$token" != *$'\n'* && "$token" != *$'\r'* ]]; then
    ip="$(metadata_request -H "X-aws-ec2-metadata-token: $token" \
      'http://169.254.169.254/latest/meta-data/public-ipv4' || true)"
    if is_ipv4 "$ip"; then printf '%s\n' "$ip"; exit 0; fi
  fi

  ip="$(metadata_request -H 'Metadata: true' \
    'http://169.254.169.254/metadata/instance/network/interface/0/ipv4/ipAddress/0/publicIpAddress?api-version=2021-02-01&format=text' || true)"
  if is_ipv4 "$ip"; then printf '%s\n' "$ip"; exit 0; fi
fi

ip="$(detect_advertise_addr || true)"
if is_ipv4 "$ip"; then printf '%s\n' "$ip"; fi

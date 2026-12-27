#!/usr/bin/env bash
# Safe standalone convergence. The CLI uses the same embedded Node helper and
# companion spec after Dokploy is ready; this path needs only Bash and Docker.
set -euo pipefail
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# `switchyard up` sets this. It takes care of the logs itself, later, and says so.
if [ "${SWITCHYARD_HTTP_LOGS:-1}" = "0" ]; then exit 0; fi
if [ "${1:-}" = "--no-http-logs" ]; then
  echo "HTTP logs stay as they are. To stop a recording: \`switchyard up --no-http-logs\`."
  exit 0
fi
# `switchyard up --no-http-logs` saves this.
if grep -Eqs '"httpLogs" *: *false' "${SWITCHYARD_CONFIG:-/etc/switchyard/config.json}"; then
  echo "HTTP logs are off in Switchyard's settings, so nothing was changed. To switch them on: \`switchyard up --http-logs\`."
  exit 0
fi
root=/etc/dokploy/traefik
image=node:22-alpine
name=switchyard-http-logs
isolation=(--network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 64 --memory 128m --log-opt max-size=1m --log-opt max-file=2)
yaml_data="$(base64 < "$script_dir/http-logs-yaml.mjs" | tr -d '\n')"
source="$(cat "$script_dir/http-logs.mjs")"
declaration='import { load } from "./http-logs-yaml.mjs";'
replacement="const { load } = await import(\"data:text/javascript;base64,$yaml_data\");"
[[ "$source" == *"$declaration"* ]] || { echo 'HTTP log helper bundle is invalid.' >&2; exit 1; }
source="${source/"$declaration"/"$replacement"}"
helper() {
  printf '%s' "$source" | docker run --rm -i "${isolation[@]}" \
    -v "$root:$root" \
    "$image" node --input-type=module - "$@" --root "$root"
}
state_of() { docker container inspect "$1" --format '{{.State.Status}} {{.State.StartedAt}}' 2>/dev/null || true; }
# Docker starts a program that fails again and again, so one look isn't enough.
stays_up() {
  local before
  before="$(state_of "$1")"
  [[ "$before" == "running "* ]] || return 1
  sleep 5
  [ "$(state_of "$1")" = "$before" ]
}
# Restart Traefik, so that it reads its settings. Fails if it doesn't stay up.
proxies=""
service=""
restart_proxies() {
  if [ -z "$proxies" ]; then # The second time, it may be down.
    for proxy in dokploy-traefik switchyard-traefik; do
      [ "$(docker inspect "$proxy" --format '{{.State.Running}}' 2>/dev/null || true)" != "true" ] || proxies+=" $proxy"
    done
    # Older installs run Dokploy's Traefik as a service.
    if [ -z "$proxies" ] && [ -n "$(docker service ps dokploy-traefik --filter desired-state=running --quiet 2>/dev/null || true)" ]; then service=dokploy-traefik; fi
  fi
  failed=""
  if [ -n "$service" ]; then docker service update --force --quiet "$service" >/dev/null || failed="$service"; fi # Docker waits until it stays up.
  for proxy in $proxies; do docker restart -t 3 "$proxy" >/dev/null || failed="${failed:-$proxy}"; done
  for proxy in $proxies; do [ -n "$failed" ] || stays_up "$proxy" || failed="$proxy"; done
  [ -z "$failed" ]
}
# Put Traefik's old settings back, and end with the reason.
stop_recording() {
  local removed
  removed="$(helper remove)"
  [[ "$removed" == *'"enabled":true'* ]] || { echo "Traefik still records visits to your sites: $removed" >&2; exit 1; }
  # Traefik only reads its settings when it starts, so it doesn't know new ones yet: no restart for them.
  if [ -n "$proxies$service" ] || [[ "$result" != *'"changed":true'* ]]; then
    restart_proxies || { echo "Traefik, which serves your sites, didn't restart properly. 'docker logs $failed' says why." >&2; exit 1; }
  fi
  helper acknowledge >/dev/null
  docker rm -f "$name" >/dev/null 2>&1 || true
  echo "$1" >&2
  exit 1
}
result="$(helper configure)" || { echo "The helper for HTTP logs ($image) didn't run. Docker's message above says why." >&2; exit 1; }
# The helper emits a single JSON object with fixed keys and validated paths.
# Never evaluate its output as shell code or print static YAML / parser errors.
if [[ "$result" != *'"enabled":true'* ]]; then
  echo "HTTP logs unavailable: $result"
  exit 0
fi
rotation_source="$(cat "$script_dir/http-logs-rotate.mjs")"
command=(node --input-type=module -e "$rotation_source" rotate --path /logs/access.log)
file_id=""
if [[ "$result" == *'"sourcePath":"/etc/dokploy/traefik/dynamic/switchyard-access/access.log"'* ]]; then
  mount="type=bind,source=$root/dynamic/switchyard-access,target=/logs"
  done_text='HTTP logs configured with bounded retention (10 MiB; checked every second).'
elif [[ "$result" == *'"sourcePath":"/etc/dokploy/traefik/dynamic/access.log"'* ]]; then
  mount="type=bind,source=$root/dynamic/access.log,target=/logs/access.log"
  command+=(--archive false)
  file_pattern='"fileId":"([0-9]+:[0-9]+)"'
  [[ "$result" =~ $file_pattern ]] || { echo 'Missing legacy log identity.' >&2; exit 1; }
  file_id="${BASH_REMATCH[1]}"
  done_text="Switchyard truncates Dokploy's Requests log in place above 10 MiB without keeping an archive."
else
  echo 'Unsupported HTTP log helper result.' >&2
  exit 1
fi
hash="$(printf '%s\n' "$image" "${isolation[@]}" "$mount" "${command[@]}" "$file_id" | sha256sum | cut -d ' ' -f 1)"
existing="$(docker inspect "$name" --format '{{ index .Config.Labels "switchyard.config-hash" }}|{{ .State.Running }}' 2>/dev/null || true)"
if [ "$existing" != "$hash|true" ]; then
  if [ -n "$existing" ]; then docker rm -f "$name" >/dev/null; fi
  docker run -d --name "$name" --restart unless-stopped "${isolation[@]}" \
    --mount "$mount" -l switchyard.managed=true -l "switchyard.config-hash=$hash" \
    "$image" "${command[@]}" >/dev/null \
    || stop_recording "The container that limits the size of the HTTP logs didn't start, so Traefik doesn't record them."
fi
if [[ "$result" == *'"changed":true'* || "$result" == *'"restartRequired":true'* ]]; then
  restart_proxies || stop_recording "HTTP logs are off, because Traefik didn't keep running with them. Its old settings are back, and it runs again."
  helper acknowledge >/dev/null
  if [ -z "$file_id" ]; then
    # The same words as in cli/src/core/http-logs.ts.
    visits="records each visit to your sites, with the time, the full address and the visitor's IP address."
    if [ -n "$proxies$service" ]; then
      done_text="HTTP logs are on: from now on, Traefik $visits It keeps about 20 MB in $root/dynamic/switchyard-access. To stop it: \`npx switchyard-cli@latest up --no-http-logs\`."
    else
      done_text="HTTP logs are ready. Nothing is recorded yet, because Traefik isn't running. Once it runs, it $visits If you don't want that: \`npx switchyard-cli@latest up --no-http-logs\`."
    fi
  fi
fi
echo "$done_text"

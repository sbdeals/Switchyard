#!/usr/bin/env bash
# Safe standalone convergence. The CLI uses the same embedded Node helper and
# companion spec after Dokploy is ready; this path needs only Bash and Docker.
set -euo pipefail
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ "${1:-}" = "--no-http-logs" ] || [ "${SWITCHYARD_HTTP_LOGS:-1}" = "0" ]; then
  echo 'HTTP logs off; existing Traefik logging and retention are preserved.'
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
restart_proxies() {
  local proxy running
  for proxy in dokploy-traefik switchyard-traefik; do
    running="$(docker inspect "$proxy" --format '{{.State.Running}}' 2>/dev/null || true)"
    if [ "$running" = "true" ]; then docker restart -t 3 "$proxy" >/dev/null; fi
  done
  helper acknowledge >/dev/null
}
result="$(helper configure)" || { echo "The helper for HTTP logs ($image) didn't run. Docker's message above says why." >&2; exit 1; }
# The helper emits a single JSON object with fixed keys and validated paths.
# Never evaluate its output as shell code or print static YAML / parser errors.
if [[ "$result" != *'"enabled":true'* ]]; then
  echo "HTTP logs unavailable: $result"
  exit 0
fi
file_id=""
rotation_source="$(cat "$script_dir/http-logs-rotate.mjs")"
command=(node --input-type=module -e "$rotation_source" rotate --path /logs/access.log)
if [[ "$result" == *'"sourcePath":"/etc/dokploy/traefik/dynamic/switchyard-access/access.log"'* ]]; then
  mount="type=bind,source=$root/dynamic/switchyard-access,target=/logs"
elif [[ "$result" == *'"sourcePath":"/etc/dokploy/traefik/dynamic/access.log"'* ]]; then
  mount="type=bind,source=$root/dynamic/access.log,target=/logs/access.log"
  command+=(--archive false)
  file_id="$(printf '%s' "$result" | sed -n 's/.*"fileId":"\([0-9]*:[0-9]*\)".*/\1/p')"
  [ -n "$file_id" ] || { echo 'Missing legacy log identity.' >&2; exit 1; }
else
  echo 'Unsupported HTTP log helper result.' >&2
  exit 1
fi
hash="$(printf '%s\n' "$image" "${isolation[@]}" "$mount" "${command[@]}" "$file_id" | sha256sum | cut -d ' ' -f 1)"
existing="$(docker inspect "$name" --format '{{ index .Config.Labels "switchyard.config-hash" }}|{{ .State.Running }}' 2>/dev/null || true)"
if [ "$existing" != "$hash|true" ]; then
  if [ -n "$existing" ]; then docker rm -f "$name" >/dev/null; fi
  if ! docker run -d --name "$name" --restart unless-stopped "${isolation[@]}" \
    --mount "$mount" -l switchyard.managed=true -l "switchyard.config-hash=$hash" \
    "$image" "${command[@]}" >/dev/null
  then
    helper remove >/dev/null
    restart_proxies
    docker rm -f "$name" >/dev/null 2>&1 || true
    echo "The container that limits the size of the HTTP logs didn't start, so Traefik doesn't record them." >&2
    exit 1
  fi
fi
if [[ "$result" == *'"changed":true'* || "$result" == *'"restartRequired":true'* ]]; then
  restart_proxies
fi
echo 'HTTP logs configured with bounded retention (10 MiB; checked every second).'

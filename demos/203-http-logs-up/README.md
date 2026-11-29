# #203 http-logs-up demo (GCP test VM)
1. Restored Dokploy's original traefik.yml (no accessLog), restarted Traefik.
2. `sudo switchyard up --headless --tag r2-httplogs` with the branch CLI (dashboard image built from codex/http-logs-up).
3. up-and-verify.log: traefik.yml now has accessLog -> dynamic/switchyard-access/access.log (JSON, headers dropped); Traefik restarted; the dashboard container mounts only that folder read-only at /var/log/switchyard-traefik-access (no acme.json or other Traefik files visible inside); `switchyard status` shows "HTTP logs: on".
4. http-logs-drawer.mp4 / png: real requests to a deployed app appear in the deployment drawer's Network (HTTP) Logs tab, query strings omitted, client IPs masked.

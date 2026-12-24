# Nested Switchyard VM (Cursor Cloud Agents)

Pre-bakes an Ubuntu 24.04 KVM guest with Docker Swarm (VXLAN + IPVS), Dokploy, and Switchyard so Cloud Agents can exercise the real stack. Wired from [`.cursor/environment.json`](../environment.json): `install` bakes the disk during a Build; `start` boots it on each agent.

The guest holds **throwaway test state only**. Credentials, volumes, and deployed apps inside it are not durable across a rebake and must not be treated as production.

## Host paths

| Path | What |
|---|---|
| `/var/lib/switchyard-vm/` | Persistent artifacts (not `/tmp`) |
| `noble-base.img` | Ubuntu 24.04 cloud image |
| `guest.qcow2` | 20G overlay, baked with Docker + Dokploy + Switchyard |
| `id_ed25519` | Throwaway SSH key (mode 0600) |
| `seed.iso` | cloud-init seed (user `ubuntu`, passwordless sudo) |
| `console.log` | QEMU serial console |
| `qemu.pid` / `tunnel.pid` | Daemon pidfiles |
| `.baked` | Marker written after a clean guest poweroff |

## SSH and local URLs

After `start.sh` reports ready:

```bash
ssh -i /var/lib/switchyard-vm/id_ed25519 -o StrictHostKeyChecking=no -p 2222 ubuntu@127.0.0.1
```

- Dokploy: http://127.0.0.1:3000
- Switchyard: http://127.0.0.1:3001
- Deep health: `curl -fsS 'http://127.0.0.1:3001/api/health?deep=1'` → `{"ok":true,"dokploy":true}`

Ports 3000/3001 are **SSH local forwards** into the guest loopback (`ssh -f -N -o ExitOnForwardFailure=yes -L 127.0.0.1:3000:127.0.0.1:3000 -L 127.0.0.1:3001:127.0.0.1:3001`). QEMU user-mode `hostfwd` does not reach processes bound to guest `127.0.0.1`.

## Logs

```bash
tail -f /var/lib/switchyard-vm/console.log
```

## Stop

From the host, ACPI poweroff (preferred; flushes `guest.qcow2`):

```bash
ssh -i /var/lib/switchyard-vm/id_ed25519 -o StrictHostKeyChecking=no -p 2222 ubuntu@127.0.0.1 'sudo systemctl poweroff'
```

Or kill the QEMU process in `/var/lib/switchyard-vm/qemu.pid`.

## Rebake

```bash
FORCE_REBAKE=1 bash .cursor/nested-vm/install.sh
```

Recreates `guest.qcow2` from `noble-base.img`, reinstalls Docker / Dokploy / Switchyard, powers off cleanly, and retouches `.baked`.

If `/dev/kvm` is missing, both scripts log a note and **exit 0** so non-nested Builds and agent starts still succeed.

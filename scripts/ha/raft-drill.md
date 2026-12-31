# Three-voter failover drill

Use disposable data only. This exercises the [etcd v3.7.5 release](https://github.com/etcd-io/etcd/releases/tag/v3.7.5) through its [v3 HTTP gateway](https://etcd.io/docs/v3.7/dev-guide/api_grpc_gateway/). It tests Raft elections and conditional key-value writes. It makes no claim about SQL promotion, application availability or the durability of user projects.

All endpoints bind to IPv4 loopback. HTTP on each machine is unauthenticated and unencrypted. Other local users may be able to access it. Use isolated machines and SSH forwards restricted to loopback. Do not expose these ports to a LAN, public interface, proxy, or cloud firewall.

| Voter | Raft peer | HTTP client |
| --- | --- | --- |
| Windows | 49701 | 49711 |
| Mac | 49702 | 49712 |
| Linux | 49703 | 49713 |

## Windows-only test

From the repository root in PowerShell, use Node 24.12 or later on Windows x64. The staging command uses the Windows curl and tar executables. It checks both upstream SHA256SUMS and the pinned release digests before extraction.

```powershell
node --test scripts/ha/raft-drill.test.mjs
$winStage = node scripts/ha/raft-stage.mjs windows
node scripts/ha/raft-drill.mjs local $winStage
node scripts/ha/raft-drill.mjs local-two $winStage
```

`local` runs three independent processes on Windows. `local-two` configures the same three voters but starts only two. Stop any temporary forwards for these six ports before running either mode.

## Windows and Mac without the third voter

Use a trusted, already configured SSH alias called `macmini`. The Mac and Linux staging commands print a shell script. Review it before running it on the intended host. The scripts download only the corresponding official archive and checksum manifest into a new private staging directory.

```powershell
node scripts/ha/raft-stage.mjs mac
$macStage = node scripts/ha/raft-stage.mjs mac | ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes macmini /bin/sh -s
```

In a dedicated terminal, start the Windows–Mac forwards. Keep this process open for the trial. Close that process with Ctrl+C when the trial ends. A failed connection to a stopped voter during an election is expected.

```powershell
ssh -T -N -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -L 127.0.0.1:49702:127.0.0.1:49702 -L 127.0.0.1:49712:127.0.0.1:49712 -R 127.0.0.1:49701:127.0.0.1:49701 macmini
```

In the staging terminal run the following commands. Leave 49703 and 49713 unused.

```powershell
$trial = "sy-ha-" + [guid]::NewGuid().ToString("N")
node scripts/ha/raft-drill.mjs mesh-two $winStage $macStage $trial
```

The single remaining voter must lose its leader and return a server error for the minority write. A timeout alone cannot prove that a write was lost. After each rejoin, the check requires the exact expected records on both machines and no extra minority writes. Four unique records should survive the two rounds.

## Full three-host trial

### Managed SSH connections

Use `raft-mesh.mjs` from Windows when each desktop has its own temporary SSH key and a file containing the previously verified Linux host key. Close any manual forwards for the drill first. Run the script printed by `node scripts/ha/raft-stage.mjs linux` on the authorized Linux host. Keep the staged archive, manifest and executable together. Leave the Linux voter stopped.

Save a JSON file outside the repository with the actual staging directories and key paths. Each path is local to the computer named in that section. The Mac alias must be configured as `macmini`. If the Linux SSH port differs from 22, set `linux.port` and pin the host at that port.

```json
{
  "windows": {
    "stage": "C:/Users/example/AppData/Local/Temp/switchyard-raft-0123456789abcdef0123456789abcdef",
    "key": "C:/Users/example/.ssh/trial",
    "knownHosts": "C:/Users/example/.ssh/trial_hosts"
  },
  "mac": {
    "stage": "/tmp/switchyard-raft.ABC12345",
    "key": "/Users/example/.ssh/trial",
    "knownHosts": "/Users/example/.ssh/trial_hosts"
  },
  "linux": {
    "stage": "/tmp/switchyard-raft.DEF67890",
    "host": "voter.example.invalid",
    "user": "trial"
  },
  "macAlias": "macmini"
}
```

```powershell
node --test scripts/ha/raft-drill.test.mjs scripts/ha/raft-mesh.test.mjs
node scripts/ha/raft-mesh.mjs "C:/private/mesh.json"
```

The launcher checks for unused ports on every host, starts the private links and all three voters, then runs the two leader failures. On exit it stops its voters, closes its SSH sessions and checks the ports again. Look for both the `verified` result and the final `cleanup` field. The launcher leaves the staging directories, reports, logs and SSH authorization in place. The operator who issued temporary access should revoke it after the trial.

### Manual SSH connections

Keep the Windows–Mac forwards. Have the authorized Linux operator prepare independent SSH forwards so each host can reach both other peer ports at the same numbered loopback address. Windows also needs both remote HTTP ports forwarded to its loopback. Do not route both surviving peers through the machine whose connectivity you plan to interrupt.

Generate a fresh trial token. Use the printed Linux staging script on a disposable x86-64 Linux host, then run the printed voter command from that fresh Linux directory. Keep the Linux voter running throughout the drill.

```powershell
$trial = "sy-ha-" + [guid]::NewGuid().ToString("N")
node scripts/ha/raft-stage.mjs linux
node scripts/ha/raft-drill.mjs linux $trial
node scripts/ha/raft-drill.mjs mesh $winStage $macStage $trial
```

The controller verifies membership, selects Windows and then Mac as leaders, and abruptly stops each owned server process. It measures the time until election and until a new confirmed write. The two surviving voters must retain every acknowledged record and accept new writes both through the leader and through a follower. Rejoins reuse their original data directories and member IDs. Linearizable and member-local reads must agree on all eight expected records. Replays must leave every key at version one.

Successful runs print a final `verified` event and save `verified.json` in the Windows trial directory. A failure leaves diagnostic logs in the staging directories. The controller closes its own voters. The operator must stop the Linux voter and the temporary forwards. Use fresh directories and a fresh trial token for each new trial. These are process failures, so separate tests are needed for power loss and network partition.

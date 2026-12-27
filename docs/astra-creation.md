# Switchyard Replay

**An owner should be able to answer “What happened to my orders?” from the same canvas they used to build the shop.**

A successful deploy can sit beside an empty database service. Both web replicas can be running while checkout logs errors. By the time a customer calls, every badge might be green again. Switchyard already knew how to draw the connections. Replay gives those connections a timeline.

After signing in, open **More tools → Replay → Try example**. In Pro, you can also open **Replay** from the Workspace toolbar. The example works even in an empty workspace.

![Replay showing the fictional shop during a database interruption, with three dependent services highlighted and both Storefront replicas running](images/replay.png)

## Try the investigation

1. Choose **Memory climbs** and **Pin to compare**. Postgres reached 97% of the sampled memory limit. Select its RAM chart to jump to the peak.
2. Choose **Database offline**. Postgres has zero of one replicas running. Select **Orders API**. Both copies are running, yet the sample includes 32 error lines. Follow the path from Storefront through Orders API to Postgres.
3. Play through **Recovery**. The receipt worker keeps logging errors after the database comes back. A useful next check is whether a recent order actually produced a receipt.
4. Select **Redis → Simulate loss**. Three services appear at risk. Turn off **Include inferred links** and the receipt worker drops out. Its link came from a name match. Add a second service to rehearse a combined loss, then **End rehearsal**.
5. Open **Investigation brief**. Read what a teammate or AI assistant would receive. Copying is explicit. The local alias key stays on screen.

The shop is a fixed, fictional recording. It uses the same player, graph analysis and report generator as a real environment. It has no callback into real service drawers.

## Use your own services

Choose **Back to workspace**, pick an environment and select 30 minutes, one hour or six hours. **Jump to last issue** or select a turning point. Drag the timeline or focus it and use the arrow keys. Open the selected service's live logs, metrics, variables or deployment history to investigate. Those drawers show current service data. Replay leaves the original canvas layout and filters alone.

**Update recording** takes a new snapshot. The time window stays fixed until you update it. Standard installations start storing observations after the upgraded dashboard first loads with its collector configured. Earlier deployment events can appear immediately. Runtime history starts with the first sample.

## What the evidence means

- **Observed** means Switchyard saw a Docker runtime state. Each of 60 intervals shows the worst sampled state per service and the replica counts from that observation. A blank interval stays blank. A running process alone says nothing about successful requests.
- **Attention** marks a missing runtime or failed deployment. **Watch** marks degraded or starting replicas, memory at or above 90%, or sampled errors. Deployment diamonds use actual recorded timestamps. A missing finish time cannot establish when an outcome happened.
- **Potential impact** follows current references back to consumers of a missing or degraded service. A solid link is a service reference. A dashed link is a name-based hint. Neither proves traffic, causation or reachability. Wiring, names and route counts reflect the current workspace. Deleted services are outside the recording.
- **Rehearsal** substitutes the selected losses for the observed interruptions when tracing paths. The readings stay intact. No stop, deploy, probe or configuration request is issued by the simulation.

## How it works

1. [The collector](../dashboard/src/lib/collector.ts) uses the existing background system session and Docker reads. [Capture](../dashboard/src/lib/replay/capture.ts) binds a verified local service to its project, environment, service kind or database engine, service ID and Dokploy app name. It skips ambiguous names. The new table stores those keys, time, replica state and numeric measurements only.
2. [Storage](../dashboard/src/lib/replay/storage.ts) uses the existing `SWITCHYARD_STORE_URL` with an independent two-connection pool, timeouts and retry backoff. Schema setup is automatic. Pruning follows metrics retention, seven days by default. One parameterized query groups authorized identities into intervals open on the left and closed on the right. It keeps independent CPU and memory peaks, sums classified error lines, and breaks runtime ties with the latest sample.
3. [GET /api/projects/replay](../dashboard/src/app/api/projects/replay/route.ts) accepts only project ID, environment ID and range. [The Dokploy adapter](../dashboard/src/lib/dokploy.ts) verifies the caller's session against a fresh project tree and checks service details four at a time. It rejects ambiguous IDs, mismatched details and environments over 64 services. The browser cannot supply a Docker name or a network target. Responses are private and uncached. The existing proxy and mutation checks stay in force.
4. [The workspace view](../dashboard/src/components/replay/ReplayView.tsx) combines those rows with timestamped workspace observations, deployment markers and a projection of the redacted graph. If storage is off or unavailable, the deploys and observations from the open view still work. Tab observations are bounded to six hours and 70,000 rows. Leaving Replay, changing scope or losing access clears the recording. No history goes into browser storage.
5. [The engine](../dashboard/src/lib/replay/engine.ts) walks consumer links in reverse, first through explicit references and then through optional hints. It visits each service once per pass, so cycles and overlapping failures yield one explanation per dependent. [The brief](../dashboard/src/lib/replay/brief.ts) uses generated aliases, closed status labels and numeric evidence. It omits names, identifiers, hosts, variable keys and values, commit text and log contents. Review timestamps, topology, service kinds and measurements before sharing them.

The collector normally samples every 20 seconds. Resource readings come from one sampled task and late measurements are omitted. Error counts cover eligible lines in a bounded 100-line tail for up to one collection interval, capped at 60 seconds. High-volume logs, sampling gaps and short failures can escape observation. Remote services and older responses without verified local placement have no local runtime history.

## Verify locally

From `dashboard/`, run `npx vitest run src/lib/replay src/lib/collector-session.test.ts` for the feature suite. The tests exercise scope changes, denied and expired sessions, missing data, failure isolation, time boundaries, cyclic graphs, pinning, playback, the example and report redaction. They use synthetic services and require no live deployment.

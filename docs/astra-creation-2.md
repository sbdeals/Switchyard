# Switchyard Flowprint

**A green server can still have a line of unhappy customers.**

Your bike shop’s booking app works. The database is healthy. Last month, 340 repairs still took longer than the two days you promised. Would faster parts deliveries help more than a quicker check-in?

I want the person who runs that shop to be able to answer that question over coffee. Switchyard already shows how your software connects. Flowprint shows what happens to the work that runs through it.

Give it three columns and it discovers the paths jobs took, including the detours. Pick a handoff, shorten it and see how many more customers would have got their bikes back on time. **Open the number to check the individual jobs behind it.**

![Flowprint showing Juniper Cycles with the parts handoff selected and 216 more repairs projected within 48 hours](images/astra-creation-2.png)

## Try it in a minute

Choose **Services → Flowprint**, even in an empty workspace. Without an account, use **Try the Flowprint demo** on the sign-in screen or visit `/login?demo=flowprint`.

1. **Follow the work.** Juniper Cycles has 6,240 synthetic events from 1,248 repairs. Wider ribbons carry more repairs. Each column is the next event.
2. **Test a change.** With a 48-hour target, halve **Parts ordered → Workshop**. Of the 489 repairs that took this handoff, 216 more would meet the target. The whole shop goes from 908 on time to 1,124, or 72.8% to 90.1%.
3. **Check the evidence.** Open **+216** for the jobs that cross the line. Choose **Inspect 489 repairs** to include jobs still late. Select another ribbon or filter to **Rebuild**. The handoff menu compares every option at the current setting.
4. **Find rework.** Choose **Change source → Paper Kite**. Some print orders need another proof. Others skip proofing. Open any observed path for individual orders. **Print report** captures the current selection and visible page of paths.

## Bring your own records

Use **Change source → CSV file** to download the sample or drop in a UTF-8 CSV. For managed local Postgres, choose **Data → Flowprint** or use the signed-in source picker. Map a case ID, a public stage name and a timestamp. A table with only the current status has no earlier steps to discover.

```csv
order_id,stage,occurred_at
41,Received,2026-05-01T08:00:00Z
42,Received,2026-05-01T09:10:00Z
41,Printed,2026-05-01T14:00:00Z
42,Proof requested,2026-05-02T10:00:00Z
41,Collected,2026-05-01T16:00:00Z
42,Printed,2026-05-03T11:00:00Z
```

The [engine](../dashboard/src/lib/flowprint/analysis.ts) sorts each case by time. Missing zones mean UTC. Ties within a millisecond are rejected. Single-event cases are counted separately. The [map](../dashboard/src/lib/flowprint/layout.ts) draws each visit in order, so a return to the same stage stays visible. Busy columns group rare stages. The calculations use the full selection.

Duration spans the first to last observation. Incomplete histories can look fast. Elapsed time includes weekends, waiting and active work. A cut shortens every occurrence of one directed handoff and holds all other intervals fixed. Each case counts once. Alternatives are evaluated independently, so their gains cannot be added together. Use the projection to choose an experiment, then measure again.

## Keep the evidence local

- The examples, CSV and database paths share one engine. CSV contents stay in browser memory. There is no external model, API key, tracking service or background sync. Flowprint ships under Switchyard’s MIT license.
- The public example receives no workspace data. The unchanged proxy protects the signed-in page and [API](../dashboard/src/app/api/flowprint/route.ts). Each POST checks origin, bounded JSON, the caller’s sealed session, current project membership and exact local Postgres service.
- The [reader](../dashboard/src/lib/flowprint/postgres.server.ts) accepts no SQL, container ID, URL or credentials. It requires one running Postgres container with the matching Swarm label. Read-only `psql` uses the local Unix socket, a fixed search path and statement and lock timeouts. Only catalog-approved, quoted columns are read.
- Use trusted databases with stable schemas. Discovery and reading are separate queries. The picker supports ordinary heap tables with simple identifiers and built-in scalar types. It excludes views, foreign tables, partitions, inheritance, row-level security and generated columns.
- Limits are 10,000 events, 40 stages and 32 visits per case. CSV files allow 2 MiB and 100 columns. Oversized catalogs and truncated database results fail closed.
- Case IDs become temporary aliases, server-side for Postgres. **Stage names and timestamps stay visible.** Sensitive-field checks cannot recognize every private detail. Choose public labels and review reports before sharing.

## How we built and checked it

Discovery agents traced the canvas, Docker, Dokploy, CLI and MCP. We chose a dashboard feature so the owner could see the paths and question the numbers in one place. Specialists built normalization, analysis, examples, source selection, case timelines, Postgres access and [tests](../dashboard/src/lib/flowprint/). I built the map, integrated the pieces and added the handoff comparison.

Independent security, accessibility and edge-case reviews caught interrupted streams, conflicting server metadata, sensitive column names, excessive keyboard stops and rounding that could hide a missed target. A production test against local Dokploy and Docker fixtures found a webpack stream import failure that unit tests missed. We fixed it and retested the signed-in flow, including permission revocation. Headless Chrome checks covered the empty workspace, public demo, keyboard controls, mobile layouts, both themes, printing and CSV round trip. No live customer database was involved.

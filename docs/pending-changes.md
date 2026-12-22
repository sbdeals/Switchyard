# Applying saved service changes

Saving variables or deployment settings does not deploy the service. The drawer,
grid card, and canvas card show the number of settings that differ from the
deployment baseline. **Deploy changes** uses the existing authorized deployment
action, including reference resolution immediately before deployment. **Later**
collapses the controls; the count remains visible and **Show** restores them.
Reloading restores the full prompt.

A new service shows no count until a deployment has succeeded, because there is
nothing to compare its settings with before that.

Databases show no count, because Dokploy does not record when a database was
deployed. Use **Redeploy** in a database's Overview tab to apply saved changes;
this restarts the database.

The count includes changed, added, and deleted variable keys, build/source and
runtime settings, Compose configuration, published ports, mounts, and the domains
of a stack. Repeated saves do not inflate it; reverting a setting removes its
difference. Comments, formatting, service names, notes, and automatic-deploy
preferences do not count. Neither do an application's domains, redirects, and
logins, which work right away, nor the password of an image registry, which
Dokploy shows only to people who may edit the application.

Only a successful deployment with a valid start timestamp advances the baseline.
The baseline comes from configuration observed before both queuing and starting
that deployment. Failed deployments and edits saved during deployment remain
pending. Missing timing data conservatively leaves the prompt visible. Tracking
starts at the first observation or save; earlier untracked edits cannot be inferred.

A change made elsewhere, for example with the command line, is noticed the next
time the dashboard reads the service. If a deployment has started since the
previous read, the change is taken to be part of it. If no dashboard was open in
the meantime, this can be wrong in two cases: a change that was made after that
deployment is not counted, although it still needs one, and a change that is
already live is counted as long as a later deployment is running or has failed.
The next successful deployment corrects both.

Metadata contains hashes of field identifiers and values, timestamps, and an
opaque revision. It contains no plaintext configuration or variable names. Only
the count and revision are sent to the browser. Files are atomically replaced
with mode `0600`, and mutations are serialized per service in the dashboard
process. The standard single-dashboard installation persists them in
`/app/data/pending-changes` on the existing `switchyard-data` volume. Custom
installations can set `SWITCHYARD_PENDING_CHANGES_DIR` to a writable persistent
directory; development defaults to `dashboard/data/pending-changes`. Multiple
dashboard processes writing the same directory are not supported.

The count never blocks the dashboard or a save. A damaged file counts as no
record yet, and tracking starts again from the current settings. If a file can't
be written, for example because the disk is full, the dashboard logs that once
and the count can be missing or out of date until writing works again.

## Verify on a test Dokploy host

1. Run this dashboard build with persistent data storage and sign in with a test
   account. Choose a disposable application with a successful deployment and an
   observable, non-secret environment variable.
2. Change two variables, review, and confirm. Check that no deployment starts,
   the running application keeps its old values, and the drawer and both card
   views show **2 changes not deployed**.
3. Choose **Later**, restore with **Show**, then reload the browser and restart
   the dashboard container. Confirm the count survives. Revert one variable and
   confirm the count drops to one.
4. Click **Deploy changes** once. Confirm one deployment starts, saved reference
   expressions are resolved with current accessible values, and the banner
   clears after success. Verify the running application now uses the new values.
5. Repeat with a deliberately failing build; confirm the changes remain pending
   and retry works. During a longer deployment, save another variable and confirm
   that edit remains pending after the first deployment succeeds. Close the
   dashboard, run `switchyard variables set A=1 --service <name> --deploy`, and
   open the dashboard after the deployment; confirm nothing counts as pending.
6. Repeat a save-only edit for build settings, a published port, and the domain
   of a Compose service. Confirm the same prompt and explicit deployment flow. Add
   a domain to an application; confirm it works right away and does not count. Check
   a restricted account still cannot read or change another account's service.

These host checks are manual; development tests use mocked Dokploy responses and
temporary metadata directories, without contacting or deploying to a host.

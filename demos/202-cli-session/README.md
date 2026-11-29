# #202 cli-session demo (GCP test VM, non-root)
- cli-session.cast: asciinema recording (play with `asciinema play cli-session.cast`), cli-session.txt: plain transcript.
- e2e-full.log: full e2e log incl. 0.2.0 baseline (run 4+ fails with "Not logged in" under Dokploy's sign-in rate limit) and the branch CLI showing "Dokploy is rate limiting sign-ins; retry in 60 s" when a fresh sign-in is forced during the limit.

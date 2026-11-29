#!/bin/bash
ssh -i ~/.ssh/switchyard_gcp switchyard-box@34.24.115.174 'S="node $HOME/cli-clisess/cli/dist/cli.js"; c(){ printf "\n\033[1;33m# %s\033[0m\n" "$*"; }
c "PR #202 demo on the GCP test VM, running as non-root user $(whoami) (no sudo)"
c "switchyard up without sudo gives a clear error"; $S up --headless 2>&1 | grep -v "^$"
c "status uses the per-user client config (mode 0600) and the Dokploy API"; ls -l ~/.config/switchyard/; $S status 2>&1 | tail -3
cd ~/cli-test/express-cli
c "8 quick variables runs reuse the cached session (0.2.0 showed Not logged in from run 4)"; for i in 1 2 3 4 5 6 7 8; do printf "run $i: "; $S variables 2>&1 | head -1; done
c "deploy streams the build log and prints the URL"; cd ~/cli-test/cli-stream && sed -i "s/version: \"[^\"]*\"/version: \"demo-$(date +%H%M)\"/;s/VERSION = \"[^\"]*\"/VERSION = \"demo-$(date +%H%M)\"/" server.js; $S deploy --service cli-stream --project usertest 2>&1 | grep -v "^#[0-9]* \(sha\|extract\|resolve\)"
c "the URL serves the new build"; bash ~/probe.sh | grep cli-stream'

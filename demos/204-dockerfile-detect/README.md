# #204 dockerfile-detect demo (GCP test VM, dashboard image built from codex/dockerfile-detect 5b4e09f)
- whoami-master-dockerfile.mp4: quick deploy of https://github.com/traefik/whoami.git with no branch given. Branch resolved to `master` (repo default), builder "Dockerfile (auto-detected)", Running; the sslip URL returns the whoami response.
- private-git-allowlist.mp4: dashboard run with `SWITCHYARD_GIT_DETECT_ALLOW_HOSTS=10.142.0.2`; quick deploy from the VM's private git server detects the Dockerfile (branch `main`), route uses the EXPOSEd port 9090, HTTP 200.
- Without the allowlist the same private host stays blocked by the SSRF guard (shown earlier in round 2). If the git server does not support filtered fetches, detection falls back to Nixpacks and says why in the builder line.

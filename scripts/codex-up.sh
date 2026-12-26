#!/usr/bin/env bash
# Launch OpenAI Codex in this repository. Pass through any Codex arguments.
set -euo pipefail

if ! command -v codex >/dev/null 2>&1; then
  echo "OpenAI Codex CLI not found on PATH. Install it with npm install -g @openai/codex" >&2
  exit 1
fi

cd "$(dirname "${BASH_SOURCE[0]}")/.."
exec codex "$@"

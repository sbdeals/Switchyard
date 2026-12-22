#!/usr/bin/env bash
# Names the failed jobs of a test run, but not those where only GitHub's machine was the
# problem: it uses port 443 itself, it froze, or it never came. The last two count as
# cancelled and have no result for a step. A step that was too slow has one: cancelled.
#
#   GH_TOKEN=... GITHUB_REPOSITORY=owner/repo scripts/ci/failed-jobs.sh RUN_ID
set -euo pipefail

gh api "repos/$GITHUB_REPOSITORY/actions/runs/$1/jobs?per_page=100" --jq '[.jobs[]
  | select(.conclusion == "failure" and all(.steps[]; .conclusion != "failure" or .name != "Free ports")
    or .conclusion == "cancelled" and any(.steps[]; .conclusion == "cancelled")) | .name] | join(", ")'

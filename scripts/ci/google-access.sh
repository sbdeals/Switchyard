#!/usr/bin/env bash
# Lets one GitHub job make, use and delete test servers in a Google Cloud
# project, or takes that back. For Google's Cloud Shell (shell.cloud.google.com):
#
#   google-access.sh PROJECT         set it up
#   google-access.sh PROJECT undo    take it back
#
# Both can be run again at any time.
#
# - Only .github/workflows/google-server.yml on the main branch of
#   github.com/sbdeals/Switchyard can sign in. Pull requests are excluded.
# - It can only touch servers and disks named switchyard-test-..., in a network of
#   their own. Other servers in the project stay out of its reach.
# - No keys or passwords are made. GitHub tells Google which job is asking.
# - The setup is free. A test server costs about 8 cents an hour while it exists.
#   Google can't limit how many the job makes, or how big. A budget alert tells
#   you if something goes wrong: Billing > Budgets & alerts.

set -euo pipefail

PROJECT=${1:-}
ACTION=${2:-setup}
if [[ ! $PROJECT =~ ^[a-z][a-z0-9-]+$ || ! $ACTION =~ ^(setup|undo)$ ]]; then
  echo "Usage: google-access.sh PROJECT [undo]" >&2
  exit 2
fi
export CLOUDSDK_CORE_PROJECT=$PROJECT CLOUDSDK_CORE_DISABLE_PROMPTS=1

REPOSITORY=1271961796 # the number that GitHub gave sbdeals/Switchyard,
OWNER=198242477       # and the one of its owner
JOB=sbdeals/Switchyard/.github/workflows/google-server.yml@refs/heads/main
REGION=us-east1
NAME=switchyard-test # the network, the account, and the start of every server's name
ACCOUNT=$NAME@$PROJECT.iam.gserviceaccount.com
POOL=switchyard-github
PROVIDER=switchyard-repo
LOG=$(mktemp)
trap 'rm -f "$LOG" "$LOG.look"' EXIT

pools() { gcloud iam workload-identity-pools "$@" --location=global; }

# ---- set it up ---------------------------------------------------------------

services() {
  gcloud services enable compute.googleapis.com iam.googleapis.com \
    sts.googleapis.com iamcredentials.googleapis.com cloudresourcemanager.googleapis.com
}

project_number() {
  number=$(gcloud projects describe "$PROJECT" --format="value(projectNumber)")
  [ -n "$number" ]
}

network() {
  gcloud compute networks describe "$NAME" ||
    gcloud compute networks create "$NAME" --subnet-mode=custom
}

addresses() {
  gcloud compute networks subnets describe "$NAME" --region="$REGION" ||
    gcloud compute networks subnets create "$NAME" --region="$REGION" --network="$NAME" --range=10.200.0.0/24
}

firewall() {
  gcloud compute firewall-rules describe "$NAME" ||
    gcloud compute firewall-rules create "$NAME" --network="$NAME" --direction=INGRESS \
      --source-ranges=0.0.0.0/0 --allow=tcp:22,tcp:80,tcp:443
}

account() {
  gcloud iam service-accounts describe "$ACCOUNT" ||
    gcloud iam service-accounts create "$NAME"
}

permissions() { # NAME PERMISSIONS
  local verb
  for verb in create update; do
    gcloud iam roles "$verb" "$1" --project="$PROJECT" --stage=GA --title="$1" --permissions="$2" && return
  done
  gcloud iam roles undelete "$1" --project="$PROJECT" || true
  return 1 # The next try updates it.
}
may="compute.instances.create,compute.instances.get,compute.instances.delete"
may+=",compute.instances.setMetadata,compute.instances.getSerialPortOutput"
may+=",compute.disks.create,compute.disks.delete"
only="(resource.type == 'compute.googleapis.com/Instance'"
only+=" && resource.name.extract('/instances/{name}').startsWith('$NAME-'))"
only+=" || (resource.type == 'compute.googleapis.com/Disk'"
only+=" && resource.name.extract('/disks/{name}').startsWith('$NAME-'))"
server_condition="title=$NAME-only,expression=$only"

sign_in() {
  pools undelete "$POOL" || true
  pools create "$POOL" || true
  pools update "$POOL" --no-disabled
}

# Repository and owner go by number, so nobody can take over a name.
who="assertion.repository_id == '$REPOSITORY' && assertion.repository_owner_id == '$OWNER'"
who+=" && assertion.workflow_ref == '$JOB'"
who+=" && (assertion.event_name == 'push' || assertion.event_name == 'workflow_dispatch' || assertion.event_name == 'schedule')"

only_that_job() {
  local mapping="google.subject='github-run-' + assertion.run_id,attribute.repository_id=assertion.repository_id"
  local provider=("$PROVIDER" --workload-identity-pool="$POOL")
  local settings=(
    --issuer-uri=https://token.actions.githubusercontent.com
    --attribute-mapping="$mapping" --attribute-condition="$who"
  )
  pools providers undelete "${provider[@]}" || true
  pools providers create-oidc "${provider[@]}" "${settings[@]}" ||
    pools providers update-oidc "${provider[@]}" "${settings[@]}"
}

job_uses_account() {
  gcloud iam service-accounts add-iam-policy-binding "$ACCOUNT" --condition=None \
    --role=roles/iam.workloadIdentityUser \
    --member="principalSet://iam.googleapis.com/projects/$number/locations/global/workloadIdentityPools/$POOL/attribute.repository_id/$REPOSITORY"
}

project_binding() { # OPERATION ROLE CONDITION
  gcloud projects "$1" "$PROJECT" --member="serviceAccount:$ACCOUNT" \
    --role="projects/$PROJECT/roles/$2" --condition="$3" --format=none
}

grant_network() {
  gcloud compute networks subnets add-iam-policy-binding "$NAME" --region="$REGION" \
    --member="serviceAccount:$ACCOUNT" --role=roles/compute.networkUser
}

step() { # Says it and tries for about five minutes: new things need a while to reach all of Google.
  count=$((count + 1))
  echo "- $count of 14: $1"
  shift
  local wait
  for wait in 5 10 15 30 60 60 60 60 0; do
    "$@" > "$LOG" 2>&1 < /dev/null && return
    [ "$wait" != 30 ] || echo "  (still trying)"
    sleep "$wait"
  done
  echo
  echo "STOPPED HERE. Send a photo of this:"
  { grep -A3 ERROR "$LOG" || cat "$LOG"; } | tail -n 12
  echo "(Are you signed in with the account that made $PROJECT?)"
  exit 1
}

setup() {
  if ! gcloud projects describe "$PROJECT" > "$LOG" 2>&1 < /dev/null && grep -q "not have permission" "$LOG"; then
    echo "This Google account can't open the project $PROJECT."
    echo "Switch to the account that made it, then paste the line again."
    exit 1
  fi
  count=0
  step "switching on the Google services it needs" services
  step "finding the project" project_number
  step "making a separate network" network
  step "giving it addresses" addresses
  step "opening it for web pages and SSH only" firewall
  step "making an account for the job, without a key" account
  step "listing what it may do" permissions switchyardTestServer "$may"
  step "listing what it may look at" permissions switchyardTestWait compute.zoneOperations.get
  step "making a sign-in for GitHub" sign_in
  step "limiting it to that one job" only_that_job
  step "letting that job use the account" job_uses_account
  step "letting the account use test servers" project_binding add-iam-policy-binding switchyardTestServer "$server_condition"
  step "letting it see when Google is done" project_binding add-iam-policy-binding switchyardTestWait None
  step "letting it use the separate network" grant_network
  echo
  echo "IT WORKED. Send back this number: $number"
  echo "(It is not a password.)"
  echo "The job keeps this access until you paste the same line with the word undo at its end."
}

# ---- take it back ------------------------------------------------------------

try() { # "Not found" means that it's already gone.
  local out
  out=$("$@" 2>&1 < /dev/null) || case $out in
    *"not found"* | *NOT_FOUND*) ;;
    *) echo "$out" >> "$LOG" ;;
  esac
}

names() { # Only resources created for the test.
  pools list --filter="name~'/workloadIdentityPools/$POOL\$'" --format="value(name)" || return
  gcloud iam service-accounts list --filter="email=$ACCOUNT" --format="value(email)" || return
  gcloud compute instances list --filter="name~'^$NAME-'" --format="value(name)" || return
  gcloud compute disks list --filter="name~'^$NAME-'" --format="value(name)" || return
  gcloud compute firewall-rules list --filter="name=$NAME" --format="value(name)" || return
  gcloud compute networks subnets list --regions="$REGION" --filter="name=$NAME" --format="value(name)" || return
  gcloud compute networks list --filter="name=$NAME" --format="value(name)"
}

undo() {
  local kind item left wait
  echo "- 1 of 4: locking GitHub out"
  try pools update "$POOL" --disabled
  # Match the grants exactly, before deleting the account changes its identity.
  try project_binding remove-iam-policy-binding switchyardTestServer "$server_condition"
  try project_binding remove-iam-policy-binding switchyardTestWait None
  if [ -s "$LOG" ]; then
    echo "Could not revoke access. Retry undo before deleting the test account." >&2
    cat "$LOG" >&2
    exit 1
  fi
  try gcloud iam service-accounts delete "$ACCOUNT"
  try pools delete "$POOL"
  echo "- 2 of 4: deleting test servers and their disks"
  for kind in instances disks; do
    { gcloud compute "$kind" list --filter="name~'^$NAME-'" --uri 2>> "$LOG" |
      grep -E "/projects/$PROJECT/(zones|regions)/[a-z0-9-]+/$kind/$NAME-[a-z0-9-]+$" || true; } |
      while read -r item; do try gcloud compute "$kind" delete "$item"; done
  done
  echo "- 3 of 4: deleting the separate network"
  try gcloud compute firewall-rules delete "$NAME"
  try gcloud compute networks subnets delete "$NAME" --region="$REGION"
  try gcloud compute networks delete "$NAME"
  echo "- 4 of 4: looking whether anything is left"
  # A listing that Google refused still counts as a success for gcloud, so look for its warning too.
  local refused="did not succeed"
  for wait in 15 30 60 0; do
    left=$(names 2> "$LOG.look" || echo "$refused" >> "$LOG.look")
    ! grep -q "$refused" "$LOG.look" || left+=" (could not look everywhere)"
    [ -n "$left" ] || break
    sleep "$wait"
  done
  echo
  if [ -z "$left" ]; then
    echo "ALL GONE. GitHub can no longer reach this project."
    echo "The Google services and the two custom role definitions stay in the project."
    return
  fi
  echo "NOT FINISHED. Paste the line again, or send a photo of this:"
  echo "$left"
  cat "$LOG" "$LOG.look" | grep -A3 "ERROR\|$refused" | tail -n 12 || true
  echo "(Are you signed in with the account that made $PROJECT?)"
  exit 1
}

echo "If a box asks you to authorize, tap Authorize."
echo "This takes a few minutes. Keep this page open."
"$ACTION"

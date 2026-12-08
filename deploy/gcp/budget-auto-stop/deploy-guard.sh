#!/usr/bin/env bash
set -euo pipefail

# Wires a Pub/Sub topic + Cloud Function to hard-stop vantage-prod when monthly budget is reached.
: "${GCP_PROJECT:?Set GCP_PROJECT}"
: "${BILLING_ACCOUNT:?Set BILLING_ACCOUNT (e.g. 012345-6789AB-CDEF01)}"
REGION="${GCP_REGION:-asia-south1}"
ZONE="${GCP_ZONE:-asia-south1-a}"
VM_NAME="${VANTAGE_VM:-vantage-prod}"
TOPIC="vantage-budget-alerts"

gcloud services enable pubsub.googleapis.com cloudfunctions.googleapis.com cloudbuild.googleapis.com run.googleapis.com

if ! gcloud pubsub topics describe "$TOPIC" >/dev/null 2>&1; then
  gcloud pubsub topics create "$TOPIC"
fi

gcloud functions deploy vantage-budget-auto-stop \
  --gen2 \
  --runtime=nodejs22 \
  --region="$REGION" \
  --source=deploy/gcp/budget-auto-stop \
  --entry-point=stopOnBudget \
  --trigger-topic="$TOPIC" \
  --set-env-vars="GCP_PROJECT=${GCP_PROJECT},GCP_ZONE=${ZONE},VANTAGE_VM=${VM_NAME}" \
  --quiet

echo "Hard auto-stop Cloud Function deployed on topic projects/${GCP_PROJECT}/topics/${TOPIC}."
echo "Attach this Pub/Sub topic to your budget in GCP Console -> Billing -> Budgets & alerts -> Manage notifications."

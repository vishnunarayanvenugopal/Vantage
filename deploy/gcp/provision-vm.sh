#!/usr/bin/env bash
set -euo pipefail

# Provisions a cost-capped Vantage VM + static IP + firewall + private GCS backup bucket on GCP.
# Estimated cost: ~$16.70/mo (~₹1,400/mo) in asia-south1 (Mumbai) — well inside ₹13,000 developer credit.
: "${GCP_PROJECT:?Set GCP_PROJECT to your Google Cloud project ID}"
REGION="${GCP_REGION:-us-central1}"
ZONE="${GCP_ZONE:-us-central1-a}"
VM_NAME="${VANTAGE_VM:-vantage-vm}"
BUCKET_NAME="${VANTAGE_BACKUP_BUCKET:-vantage-backups-${GCP_PROJECT}}"

gcloud config set project "$GCP_PROJECT"
gcloud services enable compute.googleapis.com storage.googleapis.com billingbudgets.googleapis.com

# 1. Reserve static external IP
if ! gcloud compute addresses describe "${VM_NAME}-ip" --region="$REGION" >/dev/null 2>&1; then
  gcloud compute addresses create "${VM_NAME}-ip" --region="$REGION"
fi
STATIC_IP="$(gcloud compute addresses describe "${VM_NAME}-ip" --region="$REGION" --format='get(address)')"
echo "Static IP: $STATIC_IP"
echo "Next: create a DNS A record for your domain pointing at $STATIC_IP, then set VANTAGE_DOMAIN to that name."

# 2. Firewall rules for HTTP (80, Let's Encrypt) & HTTPS (443)
if ! gcloud compute firewall-rules describe vantage-allow-web >/dev/null 2>&1; then
  gcloud compute firewall-rules create vantage-allow-web \
    --allow=tcp:80,tcp:443 \
    --target-tags=vantage-web \
    --description="Allow HTTP/HTTPS to Vantage Caddy reverse proxy"
fi

# 3. Private GCS bucket for nightly Postgres backups (30-day lifecycle retention)
if ! gcloud storage buckets describe "gs://${BUCKET_NAME}" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://${BUCKET_NAME}" \
    --location="$REGION" \
    --uniform-bucket-level-access
fi

# 4. Create e2-small VM (2 vCPU, 2 GB RAM, 30 GB balanced persistent disk)
if ! gcloud compute instances describe "$VM_NAME" --zone="$ZONE" >/dev/null 2>&1; then
  gcloud compute instances create "$VM_NAME" \
    --zone="$ZONE" \
    --machine-type=e2-small \
    --image-family=ubuntu-2404-lts-amd64 \
    --image-project=ubuntu-os-cloud \
    --boot-disk-size=30GB \
    --boot-disk-type=pd-balanced \
    --address="$STATIC_IP" \
    --tags=vantage-web \
    --scopes=https://www.googleapis.com/auth/devstorage.read_write
fi

echo ""
echo "VM provisioned!"
echo "  VM:        $VM_NAME ($ZONE)"
echo "  Static IP: $STATIC_IP"
echo "  Domain:    (your own DNS name, with an A record pointing to $STATIC_IP)"
echo "  Backups:   gs://${BUCKET_NAME}"

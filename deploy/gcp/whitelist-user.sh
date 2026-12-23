#!/usr/bin/env bash
set -euo pipefail

# Add or list whitelisted Google/Auth0 emails on a target Vantage VM.
# Usage:
#   VANTAGE_VM=my-vm GCP_ZONE=us-central1-a bash deploy/gcp/whitelist-user.sh add friend@gmail.com
#   VANTAGE_VM=my-vm GCP_ZONE=us-central1-a bash deploy/gcp/whitelist-user.sh remove friend@gmail.com
#   VANTAGE_VM=my-vm GCP_ZONE=us-central1-a bash deploy/gcp/whitelist-user.sh list

: "${VANTAGE_VM:?Set VANTAGE_VM}"
: "${GCP_ZONE:?Set GCP_ZONE}"
ACTION="${1:-list}"
EMAIL="${2:-}"

gcloud compute ssh --zone="$GCP_ZONE" "$VANTAGE_VM" --command="sudo python3 - '$ACTION' '$EMAIL' << 'PY'
import sys, subprocess
action = sys.argv[1]
email = sys.argv[2].strip().lower()
env_path = '/etc/vantage/vantage.env'
lines = open(env_path).read().splitlines()
items = []
for line in lines:
    if line.startswith('AUTH0_ALLOWED_EMAILS='):
        items = [x.strip() for x in line.split('=', 1)[1].split(',') if x.strip()]

if action == 'list':
    print('Whitelisted emails:')
    for x in items:
        print(' -', x)
    sys.exit(0)

if not email or '@' not in email:
    print('Provide a valid email address.')
    sys.exit(1)

if action == 'add':
    if not any(x.split('=')[0].lower() == email for x in items):
        items.append(email)
        print(f'Added {email}')
    else:
        print(f'{email} is already whitelisted')
elif action == 'remove':
    items = [x for x in items if x.split('=')[0].lower() != email]
    print(f'Removed {email}')
else:
    print('Unknown action. Use: list | add <email> | remove <email>')
    sys.exit(1)

out = []
found = False
for line in lines:
    if line.startswith('AUTH0_ALLOWED_EMAILS='):
        out.append('AUTH0_ALLOWED_EMAILS=' + ','.join(items))
        found = True
    else:
        out.append(line)
if not found:
    out.append('AUTH0_ALLOWED_EMAILS=' + ','.join(items))
open(env_path, 'w').write('\n'.join(out) + '\n')
subprocess.run(['systemctl', 'restart', 'vantage'], check=True)
host = next((l.split('=', 1)[1].strip() for l in out if l.startswith('LIFE_OS_PUBLIC_HOST=')), 'vantage.example.com')
print(f'vantage.service restarted. Invite link: https://{host}/?login=google')
PY"

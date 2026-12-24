#!/usr/bin/env bash
# Deploys the tracked files to Cloud Run using Google's Node.js builder.
#   GCP_PROJECT=my-project ./scripts/deploy.sh
set -euo pipefail
: "${GCP_PROJECT:?Set GCP_PROJECT to the Google Cloud project ID}"
cd "$(dirname "$0")/.."
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
# The Dockerfile is commented out, and Cloud Run would try to use it, so leave it out
git ls-files -z | grep -zvE '^(Dockerfile|\.dockerignore|backtest/|test/)' | rsync -a --from0 --files-from=- ./ "$stage/"

# The app runs as its own account, whose only role is reading and writing watchlists. Create it once:
#   gcloud iam service-accounts create stocklens-run --project "$GCP_PROJECT"
#   gcloud projects add-iam-policy-binding "$GCP_PROJECT" --role roles/datastore.user \
#       --member "serviceAccount:stocklens-run@$GCP_PROJECT.iam.gserviceaccount.com"
# Settings already on the service, such as the sign-in ones in .env.example, are kept.
# One small instance at most, none when idle: keeps usage within the free allowance
# and lets the in-memory cache and rate limiter see every request.
gcloud run deploy stocklens --project "$GCP_PROJECT" --region "${GCP_REGION:-us-central1}" \
    --source "$stage" --service-account "stocklens-run@$GCP_PROJECT.iam.gserviceaccount.com" --allow-unauthenticated --update-env-vars NODE_ENV=production \
    --min-instances 0 --max-instances 1 --memory 512Mi --cpu 1 --timeout 120 --quiet ${GCP_ACCOUNT:+--account "$GCP_ACCOUNT"}

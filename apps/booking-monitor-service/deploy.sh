#!/usr/bin/env bash
set -euo pipefail

: "${GOOGLE_CLOUD_PROJECT:?Set GOOGLE_CLOUD_PROJECT}"
: "${BOOKING_RUNNER_SECRET:?Set BOOKING_RUNNER_SECRET to the same Worker secret}"

REGION="${GOOGLE_CLOUD_REGION:-us-central1}"
SERVICE="${BOOKING_MONITOR_SERVICE:-mpltalkies-booking-monitor}"
REPOSITORY="${BOOKING_MONITOR_REPOSITORY:-mpltalkies}"
SCHEDULER_ACCOUNT="mpltalkies-booking-scheduler"
RUNTIME_ACCOUNT="mpltalkies-booking-monitor"
IMAGE="${REGION}-docker.pkg.dev/${GOOGLE_CLOUD_PROJECT}/${REPOSITORY}/${SERVICE}:latest"
WORKER_BASE="${MONITOR_API_BASE:-https://sri-krishna-tracker-api.skct-worker.workers.dev}"

gcloud config set project "${GOOGLE_CLOUD_PROJECT}"
gcloud services enable run.googleapis.com cloudscheduler.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com

gcloud artifacts repositories describe "${REPOSITORY}" --location "${REGION}" >/dev/null 2>&1 || \
  gcloud artifacts repositories create "${REPOSITORY}" --repository-format docker --location "${REGION}"

for account in "${SCHEDULER_ACCOUNT}" "${RUNTIME_ACCOUNT}"; do
  gcloud iam service-accounts describe "${account}@${GOOGLE_CLOUD_PROJECT}.iam.gserviceaccount.com" >/dev/null 2>&1 || \
    gcloud iam service-accounts create "${account}"
done

# New Google Cloud projects use the default compute identity for Cloud Build
# without the legacy broad grants. Give it only the roles required to read the
# uploaded source, build the container, write logs and push Artifact Registry.
PROJECT_NUMBER="$(gcloud projects describe "${GOOGLE_CLOUD_PROJECT}" --format='value(projectNumber)')"
BUILD_ACCOUNT="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
for role in roles/cloudbuild.builds.builder roles/artifactregistry.writer roles/storage.objectViewer roles/logging.logWriter; do
  gcloud projects add-iam-policy-binding "${GOOGLE_CLOUD_PROJECT}" \
    --member "serviceAccount:${BUILD_ACCOUNT}" --role "${role}" --condition=None --quiet >/dev/null
done

if gcloud secrets describe booking-runner-secret >/dev/null 2>&1; then
  printf '%s' "${BOOKING_RUNNER_SECRET}" | gcloud secrets versions add booking-runner-secret --data-file=-
else
  printf '%s' "${BOOKING_RUNNER_SECRET}" | gcloud secrets create booking-runner-secret --replication-policy=automatic --data-file=-
fi
gcloud secrets add-iam-policy-binding booking-runner-secret \
  --member "serviceAccount:${RUNTIME_ACCOUNT}@${GOOGLE_CLOUD_PROJECT}.iam.gserviceaccount.com" \
  --role roles/secretmanager.secretAccessor >/dev/null

gcloud builds submit --tag "${IMAGE}" .
gcloud run deploy "${SERVICE}" \
  --image "${IMAGE}" \
  --region "${REGION}" \
  --platform managed \
  --service-account "${RUNTIME_ACCOUNT}@${GOOGLE_CLOUD_PROJECT}.iam.gserviceaccount.com" \
  --no-allow-unauthenticated \
  --min 0 --max 1 --concurrency 1 \
  --cpu 1 --memory 1Gi --timeout 90 \
  --set-env-vars "MONITOR_API_BASE=${WORKER_BASE},BOOKING_RUNNER_ID=google-cloud-run,BOOKING_MONITOR_MAX_SECONDS=55,BOOKING_MONITOR_CONCURRENCY=3" \
  --set-secrets "BOOKING_RUNNER_SECRET=booking-runner-secret:latest"

SERVICE_URL="$(gcloud run services describe "${SERVICE}" --region "${REGION}" --format='value(status.url)')"
gcloud run services add-iam-policy-binding "${SERVICE}" --region "${REGION}" \
  --member "serviceAccount:${SCHEDULER_ACCOUNT}@${GOOGLE_CLOUD_PROJECT}.iam.gserviceaccount.com" \
  --role roles/run.invoker >/dev/null

if gcloud scheduler jobs describe mpltalkies-booking-monitor --location "${REGION}" >/dev/null 2>&1; then
  gcloud scheduler jobs update http mpltalkies-booking-monitor \
    --location "${REGION}" --schedule '*/15 * * * *' --time-zone Asia/Kolkata \
    --uri "${SERVICE_URL}/run" --http-method POST \
    --oidc-service-account-email "${SCHEDULER_ACCOUNT}@${GOOGLE_CLOUD_PROJECT}.iam.gserviceaccount.com" \
    --oidc-token-audience "${SERVICE_URL}"
else
  gcloud scheduler jobs create http mpltalkies-booking-monitor \
    --location "${REGION}" --schedule '*/15 * * * *' --time-zone Asia/Kolkata \
    --uri "${SERVICE_URL}/run" --http-method POST \
    --oidc-service-account-email "${SCHEDULER_ACCOUNT}@${GOOGLE_CLOUD_PROJECT}.iam.gserviceaccount.com" \
    --oidc-token-audience "${SERVICE_URL}"
fi

echo "Deployed ${SERVICE_URL}; Scheduler runs every 15 minutes."

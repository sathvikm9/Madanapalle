# MPLTalkies redundant booking monitor

This private Cloud Run service is the fast, independent schedule watcher for the six MPL theatres. Cloud Scheduler calls `POST /run` every 15 minutes. One Chromium process scans the short-lived plan issued by the Cloudflare Worker, blocks heavy media, and sends only normalized movie/show observations back to Cloudflare.

Cloudflare D1 remains the single source of truth and the only notification writer. Therefore:

- the Cloudflare 90-minute watcher remains a fallback;
- the Google watcher normally detects changes within 15 minutes;
- deterministic Cloudflare event keys prevent duplicate notifications when both runners see the same change;
- first observations create a silent baseline;
- failed/blocked pages are recorded as failures and never treated as an empty schedule;
- no BMS seat-layout key or collection data is used by this service.

Required configuration:

- `MONITOR_API_BASE`: the HTTPS Cloudflare Worker base URL.
- `BOOKING_RUNNER_SECRET`: the same 32+ character HMAC secret stored as a Worker secret.
- `BOOKING_RUNNER_ID`: optional audit name; defaults to `google-cloud-run`.

The production service must remain private. Cloud Scheduler invokes it using OIDC. Deploy with [`deploy.sh`](./deploy.sh) after authenticating `gcloud` and setting the required environment variables.

For the first few days, review `bms_booking_runner_runs` alongside `bms_booking_watch_runs`. A provider HTTP 403/429 appears as a failed target and does not overwrite a known schedule.

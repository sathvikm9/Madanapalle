import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import test from "node:test";
import worker from "../src/index.js";
import {
  authenticateBookingRunner,
  bookingRunnerCanonical,
  bookingRunnerSignature
} from "../src/booking-runner-auth.js";

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const SECRET = "runner-secret-with-at-least-thirty-two-bytes";

test("paused booking monitoring rejects signed plans and late results without touching D1", async () => {
  const env = { BOOKING_RUNNER_SECRET: SECRET, BMS_BOOKING_ALERTS_ENABLED: "false",
    BMS_TESTING_ENABLED: "true", BMS_CAPTURE_SERVICE_URL: "internal", BROWSER: {} };
  const timestamp = String(Math.floor(Date.now() / 1000));
  for (const [method, name, body] of [["GET", "plan", ""], ["POST", "results", "{}"]]) {
    const path = "/api/internal/booking-runner/" + name;
    const signature = await bookingRunnerSignature(SECRET, timestamp, method, path, body);
    const response = await worker.fetch(new Request("https://worker.example" + path, {
      method, body: body || undefined,
      headers: { "x-mpl-timestamp": timestamp, "x-mpl-signature": signature }
    }), env);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, "booking_alerts_disabled");
  }
});

test("booking runner signatures bind timestamp, method, path and exact body", async () => {
  const timestamp = "1797018000";
  const body = '{"runId":"run-1"}';
  assert.equal(
    bookingRunnerCanonical(timestamp, "post", "/api/internal/booking-runner/results", body),
    `${timestamp}\nPOST\n/api/internal/booking-runner/results\n${body}`
  );
  const signature = await bookingRunnerSignature(
    SECRET,
    timestamp,
    "POST",
    "/api/internal/booking-runner/results",
    body
  );
  assert.match(signature, /^[a-f0-9]{64}$/);
  const request = new Request("https://worker.example/api/internal/booking-runner/results", {
    method: "POST",
    headers: { "x-mpl-timestamp": timestamp, "x-mpl-signature": signature },
    body
  });
  assert.equal(await authenticateBookingRunner(request, { BOOKING_RUNNER_SECRET: SECRET }, 1_797_018_000_000), body);
});

test("booking runner rejects replayed and modified requests", async () => {
  const timestamp = "1797018000";
  const signature = await bookingRunnerSignature(
    SECRET,
    timestamp,
    "GET",
    "/api/internal/booking-runner/plan",
    ""
  );
  const replay = new Request("https://worker.example/api/internal/booking-runner/plan", {
    headers: { "x-mpl-timestamp": timestamp, "x-mpl-signature": signature }
  });
  await assert.rejects(
    authenticateBookingRunner(replay, { BOOKING_RUNNER_SECRET: SECRET }, 1_797_018_400_000),
    /invalid or expired/
  );

  const modified = new Request("https://worker.example/api/internal/booking-runner/results", {
    method: "POST",
    headers: { "x-mpl-timestamp": timestamp, "x-mpl-signature": signature },
    body: "{}"
  });
  await assert.rejects(
    authenticateBookingRunner(modified, { BOOKING_RUNNER_SECRET: SECRET }, 1_797_018_000_000),
    /invalid or expired/
  );
});

import { RequestError } from "./logic.js";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_CLOCK_SKEW_SECONDS = 5 * 60;
const encoder = new TextEncoder();

function hex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(value) {
  if (!/^[a-f0-9]{64}$/i.test(String(value || ""))) return null;
  return Uint8Array.from(String(value).match(/../g), (pair) => Number.parseInt(pair, 16));
}

export function bookingRunnerCanonical(timestamp, method, pathname, body = "") {
  return `${timestamp}\n${String(method).toUpperCase()}\n${pathname}\n${body}`;
}

export async function bookingRunnerSignature(secret, timestamp, method, pathname, body = "") {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return hex(await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(bookingRunnerCanonical(timestamp, method, pathname, body))
  ));
}

export async function authenticateBookingRunner(request, env, now = Date.now()) {
  const secret = String(env.BOOKING_RUNNER_SECRET || "");
  if (secret.length < 32) {
    throw new RequestError("The external booking runner is not configured", 503, "runner_not_configured");
  }
  const timestamp = String(request.headers.get("x-mpl-timestamp") || "").trim();
  const signature = fromHex(request.headers.get("x-mpl-signature"));
  const epoch = Number(timestamp);
  if (!signature || !Number.isInteger(epoch) || Math.abs(Math.floor(now / 1000) - epoch) > MAX_CLOCK_SKEW_SECONDS) {
    throw new RequestError("The booking runner signature is invalid or expired", 401, "invalid_runner_signature");
  }
  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_BODY_BYTES) throw new RequestError("Runner body is too large", 413, "body_too_large");
  const body = request.method === "GET" ? "" : await request.text();
  if (encoder.encode(body).byteLength > MAX_BODY_BYTES) {
    throw new RequestError("Runner body is too large", 413, "body_too_large");
  }
  const url = new URL(request.url);
  const expected = await bookingRunnerSignature(secret, timestamp, request.method, url.pathname, body);
  const expectedBytes = fromHex(expected);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    signature,
    encoder.encode(bookingRunnerCanonical(timestamp, request.method, url.pathname, body))
  );
  if (!valid || !expectedBytes) {
    throw new RequestError("The booking runner signature is invalid or expired", 401, "invalid_runner_signature");
  }
  return body;
}

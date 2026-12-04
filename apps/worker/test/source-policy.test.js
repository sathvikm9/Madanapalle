import assert from "node:assert/strict";
import test from "node:test";
import { EFFECTIVE_SHOWS_CTE, SERVER_COLLECTION_FROM, usesServerCollection } from "../src/source-policy.js";

test("uses Chrome through 3 December and server collection from 4 December", () => {
  assert.equal(SERVER_COLLECTION_FROM, "2026-12-04");
  assert.equal(usesServerCollection("2026-12-03"), false);
  assert.equal(usesServerCollection("2026-12-04"), true);
  assert.equal(usesServerCollection("2026-12-05"), true);
});

test("effective reporting rows never mix the two sources on the same date", () => {
  assert.match(EFFECTIVE_SHOWS_CTE, /shows\.show_date<'2026-12-04'/);
  assert.match(EFFECTIVE_SHOWS_CTE, /server_shows\.show_date>='2026-12-04'/);
  assert.match(EFFECTIVE_SHOWS_CTE, /server_snapshots\.phase='final'/);
  assert.doesNotMatch(EFFECTIVE_SHOWS_CTE, /server_shows\.is_current=1/);
});

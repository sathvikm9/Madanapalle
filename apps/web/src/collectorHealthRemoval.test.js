import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

test("the production header no longer shows or polls Chrome collector health", () => {
  const source = fs.readFileSync(new URL("./App.jsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /CollectorHealth/);
  assert.doesNotMatch(source, /api\/collector-status/);
  assert.doesNotMatch(source, /Collector health/);
});

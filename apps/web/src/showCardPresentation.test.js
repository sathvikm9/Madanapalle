import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

test("pending show cards stay simple while completed cards keep results", () => {
  const source = fs.readFileSync(new URL("./App.jsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /Capture window/);
  assert.doesNotMatch(source, /Final attempt/);
  assert.match(source, /<strong>Pending - \{formatDisplayTime\(show\.cutoffAt\)\}<\/strong>/);
  assert.match(source, /<small>Booking cutoff<\/small>/);
  assert.match(source, /<span>Tickets sold<\/span>/);
  assert.match(source, /<span>Gross<\/span>/);
});

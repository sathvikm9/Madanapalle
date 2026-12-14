import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

test("pending show cards stay simple while completed cards keep results", () => {
  const source = fs.readFileSync(new URL("./App.jsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /Capture window/);
  assert.doesNotMatch(source, /Final attempt/);
  assert.match(source, /show\.status === "missed"\s*\? <strong>Missing capture<\/strong>/);
  assert.match(source, /manual \? "Manually entered"/);
  assert.match(source, /<strong>Pending - \{formatDisplayTime\(show\.cutoffAt\)\}<\/strong>/);
  assert.match(source, /<small>Booking cutoff<\/small>/);
  assert.match(source, /<span>Tickets sold<\/span>/);
  assert.match(source, /<span>Gross<\/span>/);
});

test("adjusted zero shows replace price breakdown with the captured-seat note", () => {
  const source = fs.readFileSync(new URL("./App.jsx", import.meta.url), "utf8");
  assert.match(source, /show\.snapshot\?\.adjustmentReason \? \(/);
  assert.match(source, /Captured <strong>\{number\.format\(show\.snapshot\.rawSold\)\}<\/strong> seats · marked as <strong>0<\/strong>/);
  assert.match(source, /open && !show\.snapshot\?\.adjustmentReason/);
});

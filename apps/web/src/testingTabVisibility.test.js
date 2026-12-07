import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

test("the internal server testing dashboard stays hidden from production navigation", () => {
  const source = fs.readFileSync(new URL("./App.jsx", import.meta.url), "utf8");
  assert.match(source, /const BMS_TESTING_TAB_ENABLED = false;/);
});

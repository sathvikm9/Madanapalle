import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

test("production navigation stays simple and hides the internal testing dashboard", () => {
  const appSource = fs.readFileSync(new URL("./App.jsx", import.meta.url), "utf8");
  const reportsSource = fs.readFileSync(new URL("./ReportsView.jsx", import.meta.url), "utf8");
  assert.match(appSource, /const BMS_TESTING_TAB_ENABLED = false;/);
  assert.match(appSource, />\s*Reports\s*</);
  assert.doesNotMatch(appSource, />\s*Movie Reports\s*</);
  assert.doesNotMatch(appSource, /Collection Desk/);
  assert.match(appSource, /<strong>MPLTalkies<\/strong>/);
  assert.match(reportsSource, />\s*Movie Report\s*</);
  assert.match(reportsSource, />\s*Theatre Report\s*</);
});

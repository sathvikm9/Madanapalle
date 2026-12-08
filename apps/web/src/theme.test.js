import test from "node:test";
import assert from "node:assert/strict";
import { applyTheme, normalizeTheme, oppositeTheme, THEME_STORAGE_KEY } from "./theme.js";

test("theme normalization keeps the existing regular mode as the default", () => {
  assert.equal(normalizeTheme(), "light");
  assert.equal(normalizeTheme("unknown"), "light");
  assert.equal(normalizeTheme("dark"), "dark");
});

test("theme toggle moves between dark and regular mode", () => {
  assert.equal(oppositeTheme("light"), "dark");
  assert.equal(oppositeTheme("dark"), "light");
});

test("applying a theme updates the PWA chrome and persists the choice", () => {
  const values = new Map();
  const themeMeta = { setAttribute: (name, value) => values.set(`theme:${name}`, value) };
  const statusMeta = { setAttribute: (name, value) => values.set(`status:${name}`, value) };
  const documentRef = {
    documentElement: { dataset: {}, style: {} },
    querySelector: (selector) => selector.includes("theme-color") ? themeMeta : statusMeta
  };
  const storage = { setItem: (key, value) => values.set(key, value) };

  assert.equal(applyTheme("dark", documentRef, storage), "dark");
  assert.equal(documentRef.documentElement.dataset.theme, "dark");
  assert.equal(documentRef.documentElement.style.colorScheme, "dark");
  assert.equal(values.get("theme:content"), "#101614");
  assert.equal(values.get("status:content"), "black-translucent");
  assert.equal(values.get(THEME_STORAGE_KEY), "dark");
});

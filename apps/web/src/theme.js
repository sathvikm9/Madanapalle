export const THEME_STORAGE_KEY = "mpltalkies-color-mode";

export function normalizeTheme(value) {
  return value === "dark" ? "dark" : "light";
}

export function readStoredTheme(storage = globalThis.localStorage) {
  try {
    return normalizeTheme(storage?.getItem(THEME_STORAGE_KEY));
  } catch {
    return "light";
  }
}

export function oppositeTheme(theme) {
  return normalizeTheme(theme) === "dark" ? "light" : "dark";
}

export function applyTheme(theme, documentRef = globalThis.document, storage = globalThis.localStorage) {
  const normalized = normalizeTheme(theme);
  if (!documentRef?.documentElement) return normalized;

  documentRef.documentElement.dataset.theme = normalized;
  documentRef.documentElement.style.colorScheme = normalized;

  const themeColor = documentRef.querySelector('meta[name="theme-color"]');
  if (themeColor) themeColor.setAttribute("content", normalized === "dark" ? "#101614" : "#17201e");

  const statusBar = documentRef.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
  if (statusBar) statusBar.setAttribute("content", normalized === "dark" ? "black-translucent" : "default");

  try {
    storage?.setItem(THEME_STORAGE_KEY, normalized);
  } catch {
    // Theme still applies when private browsing blocks local storage.
  }
  return normalized;
}

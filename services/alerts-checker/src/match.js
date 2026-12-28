// Matching a watched movie name against titles on BookMyShow and District.
// "Peddi" matches "Peddi", "Peddi (Telugu)" and "Peddi 3D", but "King" never matches "Kingdom".

const NOISE = new Set([
  "the", "movie", "film", "2d", "3d", "4dx", "imax", "telugu", "tamil", "hindi", "kannada", "malayalam",
  "english", "dubbed", "version", "re", "release", "rerelease"
]);

export function words(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter(Boolean);
}

export const titleKey = (text) => words(text).filter((word) => !NOISE.has(word)).join(" ");

function withinOneEdit(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i += 1; j += 1; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else { i += 1; j += 1; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

// Every significant word of the watched name must appear in the title, in order.
// Words of 5+ letters may differ by one letter (Vidudala / Vidudhala); shorter ones must be exact.
export function titleMatches(watchName, title) {
  const wanted = titleKey(watchName).split(" ").filter(Boolean);
  const have = titleKey(title).split(" ").filter(Boolean);
  if (!wanted.length || !have.length) return false;
  let at = 0;
  for (const word of wanted) {
    let found = -1;
    for (let k = at; k < have.length; k += 1) {
      if (have[k] === word || (word.length >= 5 && withinOneEdit(word, have[k]))) { found = k; break; }
    }
    if (found < 0) return false;
    at = found + 1;
  }
  // A short one-word watch ("King", "Ra") must be the title's first word, so it doesn't match a
  // longer title that merely contains it ("Lion King Returns"). Longer words ("Doomsday") match anywhere.
  return wanted.length > 1 || wanted[0].length >= 5 || have[0] === wanted[0];
}

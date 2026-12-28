#!/usr/bin/env node
// Test run: reads the city list and all 6 theatres once and prints what it sees.
// Sends no alerts and saves nothing. Use it on the server before starting the real checker.
import path from "node:path";
import { Browser } from "./browser.js";
import { assertPage, extractInitialState, extractNextData, parseCityMovies, parseDistrictVenue, parseVenuePage } from "./parse.js";
import { BMS_VENUES, DISTRICT_VENUES, bmsCityMoviesUrl, bmsVenueUrl, districtVenueUrl } from "./venues.js";
import { indiaToday } from "./checker.js";

const browser = new Browser({ profileDir: path.resolve(process.env.ALERTS_DATA_DIR || "./data", "chrome-profile"), headless: process.env.HEADLESS !== "false", executablePath: process.env.CHROME_PATH || undefined });
const today = indiaToday();
const pause = () => new Promise((resolve) => setTimeout(resolve, 2000));
let failures = 0;

async function step(label, work) {
  try { await work(); }
  catch (error) { failures += 1; console.log(`✗ ${label}: ${error.name}: ${error.message}`); }
}
const show = (scan) => scan.movies.map((movie) => `${movie.title} [${movie.versions.map((v) => `${v.language} ${v.format}: ${v.shows.map((s) => s.time).join(", ")}`).join(" | ")}]`).join("; ") || "no shows";

await step("BookMyShow city list", async () => {
  const page = await browser.get("bms", bmsCityMoviesUrl());
  assertPage(page.status, page.html, "__INITIAL_STATE__");
  const movies = parseCityMovies(extractInitialState(page.html));
  console.log(`✓ Bookable in Madanapalle on BookMyShow: ${movies.map((m) => `${m.title} (${m.code})`).join(", ") || "none"}`);
});
for (const venue of BMS_VENUES) {
  await pause();
  await step(venue.name, async () => {
    const page = await browser.get("bms", bmsVenueUrl(venue, today.replaceAll("-", "")));
    assertPage(page.status, page.html, "__INITIAL_STATE__");
    const scan = parseVenuePage(extractInitialState(page.html), venue.code, today.replaceAll("-", ""));
    console.log(`✓ ${venue.name}: open dates ${scan.openDates.join(", ") || "none"}; ${scan.date}: ${show(scan)}`);
  });
}
for (const venue of DISTRICT_VENUES) {
  await pause();
  await step(venue.name, async () => {
    const page = await browser.get("district", districtVenueUrl(venue, today));
    assertPage(page.status, page.html, "__NEXT_DATA__");
    const scan = parseDistrictVenue(extractNextData(page.html), venue.cinemaId, today);
    console.log(`✓ ${venue.name}: open dates ${scan.openDates.join(", ") || "none"}; ${scan.date}: ${show(scan)}`);
  });
}
await browser.close();
console.log(failures ? `\n${failures} check(s) failed.` : "\nAll checks worked.");
process.exit(failures ? 1 : 0);

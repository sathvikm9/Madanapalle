import assert from "node:assert/strict";
import test from "node:test";
import { movieBannerUrl, moviePosterUrl } from "./moviePosters.js";

test("wide reports use separate landscape artwork and match the same aliases", () => {
  assert.match(movieBannerUrl("Alias Rukmini"), /Alias-Rukmini1-.*width=720$/);
  assert.notEqual(movieBannerUrl("Oo Torture Prema"), moviePosterUrl("Oo Torture Prema"));
  assert.equal(movieBannerUrl("AOT - Aakasamlo Oka Tara"), movieBannerUrl("Aakasamlo Oka Tara"));
  assert.equal(movieBannerUrl("Unknown release"), null);
});

test("movie reports match verified artwork across punctuation and case changes", () => {
  assert.equal(moviePosterUrl("Vrushakarma"), "https://in.bmscdn.com/events/moviecard/ET00472260.jpg");
  assert.equal(moviePosterUrl("AOT - Aakasamlo Oka Tara"), moviePosterUrl("Aakasamlo Oka Tara"));
  assert.equal(moviePosterUrl("MR BHAARATH"), moviePosterUrl("Mr. Bhaarath"));
});

test("new catalog titles can use an event ID without a hardcoded poster", () => {
  assert.equal(moviePosterUrl("New release", "ET00987654"), "https://in.bmscdn.com/events/moviecard/ET00987654.jpg");
  assert.equal(moviePosterUrl("New release", "ET123/invalid"), null);
  assert.match(moviePosterUrl("Oo Torture Prema", "MV242445"), /^https:\/\/cdn\.district\.in\/.*oo-torture-prema/);
});

test("District-only releases use the schedule artwork without a manual mapping", () => {
  assert.equal(moviePosterUrl("Upcoming", null, "portrait.jpg"),
    "https://cdn.district.in/movies-assets/images/cinema/portrait.jpg?im=Resize,width=400");
  assert.equal(movieBannerUrl("Upcoming", "wide.jpg"),
    "https://cdn.district.in/movies-assets/images/cinema/wide.jpg?im=Resize,width=720");
});

test("a missing title, different version or sequel cannot inherit another poster", () => {
  for (const title of [undefined, "", "Train (Hindi)", "Vrushakarma 2", "Alias"]) {
    assert.equal(moviePosterUrl(title), null);
  }
});

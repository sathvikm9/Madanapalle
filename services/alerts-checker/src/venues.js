// The six Madanapalle theatres the alerts checker watches. Five are on BookMyShow; Sai Chitra
// sells through District. These are independent of the collection tracker's configuration.
export const BMS_CITY = Object.freeze({ slug: "madanapalle", regionCode: "MDNP" });

export const VENUES = Object.freeze([
  Object.freeze({ code: "SKMD", name: "Sri Krishna", provider: "bookmyshow", slug: "sri-krishna-a-c-laser-4k-dolby-atmos-madanapalle" }),
  Object.freeze({ code: "RTDM", name: "Ravi", provider: "bookmyshow", slug: "ravi-a-c-4k-laser-dolby-surround-71-madanapalle" }),
  Object.freeze({ code: "ASRM", name: "ASR", provider: "bookmyshow", slug: "asr-a-c-4k-laser-dolby-surround-71-madanapalle" }),
  Object.freeze({ code: "MSDR", name: "Mini Siddartha", provider: "bookmyshow", slug: "siddartha-cinemasscreen-2-dolby-lasermadanapalle" }),
  Object.freeze({ code: "SUTD", name: "Sunil", provider: "bookmyshow", slug: "sunil-a-c-4k-laser-dolby-atmos-madanapalle" }),
  Object.freeze({
    code: "SCM",
    name: "Sai Chitra",
    provider: "district",
    cinemaId: 4903,
    url: "https://www.district.in/movies/sai-chitra-theatre-a-c-4k-laser-dolby-surround-7-madanapalle-CD4903"
  })
]);

export const BMS_VENUES = VENUES.filter((venue) => venue.provider === "bookmyshow");
export const DISTRICT_VENUES = VENUES.filter((venue) => venue.provider === "district");
export const venueByCode = (code) => VENUES.find((venue) => venue.code === code) || null;

export const bmsCityMoviesUrl = () => `https://in.bookmyshow.com/explore/movies-${BMS_CITY.slug}`;
export const bmsVenueUrl = (venue, dateCode) =>
  `https://in.bookmyshow.com/cinemas/${BMS_CITY.slug}/${venue.slug}/buytickets/${venue.code}/${dateCode}`;
export const bmsMovieUrl = (eventCode, dateCode) =>
  `https://in.bookmyshow.com/movies/${BMS_CITY.slug}/movie/buytickets/${eventCode}/${dateCode}`;
export const bmsSeatLayoutUrl = (eventCode, venueCode, sessionId, dateCode) =>
  `https://in.bookmyshow.com/movies/${BMS_CITY.slug}/seat-layout/${eventCode}/${venueCode}/${sessionId}/${dateCode}`;
export function districtVenueUrl(venue, isoDate) {
  const url = new URL(venue.url);
  if (isoDate) url.searchParams.set("fromdate", isoDate);
  return url.toString();
}

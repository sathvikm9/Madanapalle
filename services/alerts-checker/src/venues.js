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

// The small data addresses the sites' own pages use.
export const bmsVenueDataUrl = (venue, dateCode) =>
  `https://in.bookmyshow.com/api/v3/mobile/showtimes/byvenue?dateCode=${dateCode}&venueCode=${venue.code}&regionCode=${BMS_CITY.regionCode}`;
export const districtSessionsUrl = (venue, isoDate) =>
  `https://www.district.in/gw/consumer/movies/v1/cinema/sessions?meta=1&reqData=1&version=3&site_id=1&channel=mweb&child_site_id=1&platform=district&cinemaId=${venue.cinemaId}&date=${isoDate}`;

// District's web page makes up a guest token like this for every visitor who isn't logged in.
export function districtGuestHeaders() {
  const pick = (n, chars) => Array.from({ length: n }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
  return {
    accept: "application/json",
    "x-app-type": "ed_mweb",
    "x-guest-token": `${Date.now()}_${pick(18, "0123456789")}_${pick(11, "abcdefghijklmnopqrstuvwxyz0123456789")}`,
    "x-request-id": crypto.randomUUID()
  };
}

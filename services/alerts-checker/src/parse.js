// Reads the data BookMyShow and District embed in their own pages. Nothing here touches the
// network: the checker fetches the HTML inside a real browser and passes it in.

export class PageError extends Error {
  constructor(message, code = "page_changed") {
    super(message);
    this.name = "PageError";
    this.code = code;
  }
}

export class Blocked extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = "Blocked";
    this.status = status;
  }
}

const CHALLENGE = /just a moment|cf-chl|attention required|verify you are human|are you a robot|access denied|request unsuccessful/i;

// Raises Blocked for a challenge, 403 or 429; never tries to get past one.
export function assertPage(status, html, marker) {
  const text = String(html || "");
  if (status === 403 || status === 429) throw new Blocked(`HTTP ${status}`, status);
  if (!text.includes(marker) && CHALLENGE.test(text.slice(0, 200_000))) throw new Blocked("verification page", status);
  if (status !== 200) throw new PageError(`HTTP ${status}`, "http_error");
  if (!text.includes(marker)) throw new PageError(`page has no ${marker}`);
}

export function extractInitialState(html) {
  const text = String(html || "");
  const at = text.indexOf("window.__INITIAL_STATE__");
  if (at < 0) throw new PageError("no __INITIAL_STATE__ in page");
  let start = text.indexOf("=", at) + 1;
  while (/\s/.test(text[start] || "")) start += 1;
  if (text[start] !== "{") throw new PageError("page state is not an object");
  let depth = 0, inString = false, escaped = false, end = start;
  for (; end < text.length; end += 1) {
    const ch = text[end];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}" && --depth === 0) { end += 1; break; }
  }
  try { return JSON.parse(text.slice(start, end)); }
  catch (error) { throw new PageError(`page state is not valid JSON: ${error.message}`); }
}

export function extractNextData(html) {
  const match = String(html || "").match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match) throw new PageError("no __NEXT_DATA__ in District page");
  try { return JSON.parse(match[1]); }
  catch (error) { throw new PageError(`District page data is not valid JSON: ${error.message}`); }
}

function* walk(root) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (Array.isArray(node)) stack.push(...node);
    else if (node && typeof node === "object") {
      yield node;
      stack.push(...Object.values(node));
    }
  }
}

// BookMyShow's city movie list: every movie that can be booked somewhere in the city.
export function parseCityMovies(state) {
  const movies = new Map();
  for (const node of walk(state)) {
    if (node["@type"] !== "ListItem" || typeof node.name !== "string" || typeof node.url !== "string") continue;
    const code = node.url.match(/\/(ET\d{8})(?:[/?#]|$)/)?.[1];
    if (code && !movies.has(code)) movies.set(code, { code, title: node.name.trim() });
  }
  const list = [...movies.values()];
  const listed = [...walk(state)].some((node) => node["@type"] === "ItemList");
  if (!listed) throw new PageError("city movie list not found");
  return list.sort((a, b) => a.title.localeCompare(b.title));
}

const dateCodeToIso = (code) => `${code.slice(0, 4)}-${code.slice(4, 6)}-${code.slice(6, 8)}`;

// Turns BookMyShow's theatre listing (one date) into { openDates, movies }.
function bmsListing(venueCode, dateCode, dates, events) {
  const openDates = [...new Set((dates || [])
    .filter((entry) => entry && entry.isDisabled === false && /^\d{8}$/.test(String(entry.DateCode)))
    .map((entry) => String(entry.DateCode)))].sort();
  const movies = [];
  for (const event of events || []) {
    const versions = (event.ChildEvents || []).map((child) => ({
      code: String(child.EventCode || ""),
      language: String(child.EventLanguage || ""),
      format: String(child.EventDimension || ""),
      shows: (child.ShowTimes || [])
        .filter((show) => String(show.ShowDateCode || dateCode) === dateCode)
        .map((show) => ({ time: String(show.ShowTime || "").trim(), screen: String(show.ScreenName || "").trim(), sessionId: String(show.SessionId || "") }))
        .filter((show) => show.time)
    })).filter((version) => version.code && version.shows.length);
    if (versions.length) movies.push({ title: String(event.EventTitle || "").trim(), code: String(event.EventCode || ""), versions });
  }
  return { venueCode, dateCode, date: dateCodeToIso(dateCode), openDates, movies };
}

// BookMyShow's small theatre data (api/v3/mobile/showtimes/byvenue): the same listing as the
// theatre page, about 14 KB. It answers a closed date with the nearest open one; Date says which.
export function parseBmsVenueData(data, venueCode) {
  if (!data || typeof data !== "object" || !("ShowDatesArray" in data || "ShowDetails" in data)) throw new PageError("BookMyShow theatre data has an unexpected shape");
  const details = Array.isArray(data.ShowDetails) ? data.ShowDetails[0] : data.ShowDetails;
  const dateCode = String(details?.Date || "");
  if (!/^\d{8}$/.test(dateCode)) {
    // No shows on any date: a theatre with nothing open.
    return { venueCode, dateCode: "", date: "", openDates: [], movies: [] };
  }
  return bmsListing(venueCode, dateCode, data.ShowDatesArray, details?.Event);
}

// A theatre page: its open dates and, for the requested date, every movie with its language
// and format versions and shows.
export function parseVenuePage(state, venueCode, dateCode) {
  const queries = state?.venueShowtimesFunctionalApi?.queries;
  if (!queries || typeof queries !== "object") throw new PageError("theatre showtimes data missing");
  const key = Object.keys(queries).find((name) => name === `getShowtimesByVenue-${venueCode}-${dateCode}`)
    || Object.keys(queries).find((name) => name.startsWith(`getShowtimesByVenue-${venueCode}-`));
  const query = key ? queries[key] : null;
  if (!query) throw new PageError("theatre showtimes query missing");
  // BookMyShow answers a closed date with the nearest open one; the query name says which.
  dateCode = key.slice(key.lastIndexOf("-") + 1);
  if (!/^\d{8}$/.test(dateCode)) throw new PageError("theatre showtimes date missing");
  if (query.status && query.status !== "fulfilled") throw new PageError(`theatre showtimes query is ${query.status}`);
  const data = query.data || {};
  const dates = [];
  for (const node of walk(data)) if (typeof node.DateCode === "string" && "isDisabled" in node) dates.push(node);
  return bmsListing(venueCode, dateCode, dates, data?.showDetailsTransformed?.Event);
}

// Sai Chitra on District: open dates and, for the requested date, the movies and shows.
export function parseDistrictVenue(nextData, cinemaId, isoDate) {
  const sources = [
    nextData?.props?.pageProps?.initialState?.movies?.cinemaSessions,
    nextData?.props?.pageProps?.data?.serverState?.cinemaSessions,
    nextData?.props?.pageProps?.data?.serverState,
    nextData?.props?.pageProps?.initialState?.cinemaSessions
  ].filter((source) => source && typeof source === "object");
  // District repeats the same block in several places of its page; read each one once.
  const payloads = [...new Map(sources.flatMap((source) => Object.entries(source))
    .filter(([, item]) => String(item?.meta?.cinema?.id || "") === String(cinemaId))).values()];
  if (!payloads.length) throw new PageError("District page has no Sai Chitra sessions block");
  const openDates = new Set();
  const byMovie = new Map();
  for (const payload of payloads) {
    for (const date of payload?.data?.sessionDates || []) if (/^\d{4}-\d{2}-\d{2}$/.test(String(date))) openDates.add(String(date));
    const groups = payload?.pageData?.arrangedSessions?.length ? payload.pageData.arrangedSessions
      : payload?.arrangedSessions?.length ? payload.arrangedSessions
        : [{ data: payload?.meta?.movies?.[0] || {}, sessions: payload?.pageData?.sessions || [] }];
    for (const group of groups) {
      const meta = group?.data || {};
      const title = String(group?.entityName || meta.name || meta.label || "").trim();
      for (const session of group?.sessions || []) {
        const date = String(session.showDate || "");
        if (/^\d{4}-\d{2}-\d{2}$/.test(date)) openDates.add(date);
        if (date !== isoDate || !title) continue;
        const code = String(session.mid || meta.id || "");
        const key = `${title}|${code}`;
        if (!byMovie.has(key)) byMovie.set(key, { title, code, versions: [{ code, language: String(session.lang || meta.lang || ""), format: String(session.scrnFmt || ""), shows: [] }] });
        const time = String(session.showTimeText || "").trim();
        const shows = byMovie.get(key).versions[0].shows;
        const sessionId = String(session.sid || "");
        if (time && !shows.some((show) => (sessionId && show.sessionId === sessionId) || (!sessionId && show.time === time))) {
          const seats = (Array.isArray(session.areas) ? session.areas : [])
            .filter((area) => Number.isFinite(Number(area?.sAvail)))
            .map((area) => ({
              label: String(area.label || "").replace(/\s*\(.*?\)\s*/g, " ").replace(/\s+/g, " ").trim(),
              avail: Number(area.sAvail),
              total: Number.isFinite(Number(area.sTotal)) ? Number(area.sTotal) : null,
              price: Number.isFinite(Number(area.price)) ? Number(area.price) : null
            }));
          shows.push({ time, screen: String(session.audi || ""), sessionId, ...(seats.length ? { seats } : {}) });
        }
      }
    }
  }
  return { venueCode: "SCM", date: isoDate, dateCode: isoDate.replaceAll("-", ""), openDates: [...openDates].sort(), movies: [...byMovie.values()] };
}

// District's small cinema data (gw/consumer/movies/v1/cinema/sessions), about 7 KB.
export function parseDistrictSessions(data, cinemaId, isoDate) {
  if (!data || typeof data !== "object" || !data.meta) throw new PageError("District cinema data has an unexpected shape");
  // The answer is for the cinema asked for; an empty date may leave out the cinema's details.
  const payload = { ...data, meta: { ...data.meta, cinema: { ...(data.meta.cinema || {}), id: data.meta.cinema?.id ?? cinemaId } } };
  return parseDistrictVenue({ props: { pageProps: { initialState: { movies: { cinemaSessions: { [`${cinemaId}${isoDate}`]: payload } } } } } }, cinemaId, isoDate);
}

// Small data answers are JSON; a verification page or 403/429 means blocked.
export function parseJsonAnswer(status, text) {
  if (status === 403 || status === 429) throw new Blocked(`HTTP ${status}`, status);
  const body = String(text || "");
  if (/^\s*</.test(body) && CHALLENGE.test(body.slice(0, 50_000))) throw new Blocked("verification page", status);
  if (status !== 200) throw new PageError(`HTTP ${status}`, "http_error");
  try { return JSON.parse(body); }
  catch { throw new PageError("answer is not JSON"); }
}

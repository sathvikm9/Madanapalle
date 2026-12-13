const whole = new Intl.NumberFormat("en-IN");
const money = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0
});

const TOTAL_KEYS = ["screenedShows", "capturedShows", "housefullShows", "ticketsSold", "capacity", "collectionPaise"];

function emptyTotals() {
  return {
    screenedShows: 0,
    capturedShows: 0,
    housefullShows: 0,
    ticketsSold: 0,
    capacity: 0,
    collectionPaise: 0
  };
}

function addTotals(target, source = {}) {
  for (const key of TOTAL_KEYS) target[key] += Number(source[key] || 0);
  return target;
}

function normalizedLabel(value) {
  return String(value || "").trim().toLocaleLowerCase("en-IN");
}

export function sortMoviesByGross(movies) {
  return [...(Array.isArray(movies) ? movies : [])].sort((left, right) =>
    Number(right?.collectionPaise || 0) - Number(left?.collectionPaise || 0)
    || Number(right?.ticketsSold || 0) - Number(left?.ticketsSold || 0)
    || String(right?.lastTrackedDate || right?.firstTrackedDate || "").localeCompare(String(left?.lastTrackedDate || left?.firstTrackedDate || ""))
    || String(left?.title || "").localeCompare(String(right?.title || ""))
  );
}

export function orderMoviesForPicker(movies) {
  const grossRanked = sortMoviesByGross(movies);
  const hasAuthoritativeRunningState = grossRanked.some((movie) => typeof movie?.isRunning === "boolean");
  if (hasAuthoritativeRunningState) {
    return [
      ...grossRanked.filter((movie) => movie?.isRunning),
      ...grossRanked.filter((movie) => !movie?.isRunning)
    ];
  }
  const latestTrackedDate = grossRanked.reduce(
    (latest, movie) => movie?.lastTrackedDate > latest ? movie.lastTrackedDate : latest,
    ""
  );

  return [
    ...grossRanked.filter((movie) => movie?.lastTrackedDate === latestTrackedDate),
    ...grossRanked.filter((movie) => movie?.lastTrackedDate !== latestTrackedDate)
  ];
}

function normalizedSearch(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("en-IN")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function editDistance(left, right) {
  if (left === right) return 0;
  if (!left.length) return right.length;
  if (!right.length) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
    const current = [leftIndex + 1];
    for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
      current.push(Math.min(
        current[rightIndex] + 1,
        previous[rightIndex + 1] + 1,
        previous[rightIndex] + (left[leftIndex] === right[rightIndex] ? 0 : 1)
      ));
    }
    previous = current;
  }
  return previous[right.length];
}

export function movieMatchesSearch(title, query) {
  const wanted = normalizedSearch(query);
  if (!wanted) return true;
  const candidate = normalizedSearch(title);
  if (candidate.includes(wanted)) return true;

  const candidateWords = candidate.split(" ").filter(Boolean);
  return wanted.split(" ").filter(Boolean).every((token) => candidateWords.some((word) => {
    if (word.includes(token) || token.includes(word)) return true;
    if (token.length < 4 || Math.abs(word.length - token.length) > 2) return false;
    return editDistance(word, token) <= (token.length >= 7 ? 2 : 1);
  }));
}

export function defaultReportStartDate(endDate, firstDate, days = 30) {
  const date = new Date(`${endDate}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() - Math.max(0, days - 1));
  const startDate = date.toISOString().slice(0, 10);
  return startDate < firstDate ? firstDate : startDate;
}

export function previousReportDate(currentDate, firstDate = "2026-08-21") {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(currentDate || ""))) return firstDate;
  const date = new Date(`${currentDate}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  const previousDate = date.toISOString().slice(0, 10);
  return previousDate < firstDate ? firstDate : previousDate;
}

export function completedTheatreReportDate(currentDate, latestCompletedDate, firstDate = "2026-08-21") {
  const fallback = previousReportDate(currentDate, firstDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(latestCompletedDate || ""))) return fallback;
  if (latestCompletedDate < firstDate) return firstDate;
  return latestCompletedDate > currentDate ? currentDate : latestCompletedDate;
}

export function movieReportStartDate(movie, firstDate) {
  const candidates = [movie?.premiereDate, movie?.dayOneDate, movie?.firstTrackedDate];
  return candidates.find((date) => /^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) || firstDate;
}

function addIsoDays(date, days) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) return null;
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function movieReportRange(movie, view = "full", maxDate) {
  if (!movie) return null;
  const firstTrackedDate = movie.firstTrackedDate || movie.dayOneDate || maxDate;
  const runStartDate = movieReportStartDate(movie, firstTrackedDate);
  const dayOneDate = movie.dayOneDate || firstTrackedDate;
  const fullRunEnd = [movie.lastTrackedDate, maxDate]
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")))
    .sort()[0] || runStartDate;

  let endDate = fullRunEnd;
  if (view === "opening") endDate = [dayOneDate, fullRunEnd].sort()[0];
  if (view === "week1") endDate = [addIsoDays(dayOneDate, 6), fullRunEnd].filter(Boolean).sort()[0];

  return {
    startDate: runStartDate,
    endDate: endDate < runStartDate ? runStartDate : endDate,
    hasPremiere: Boolean(movie.premiereDate),
    fullRunStartDate: runStartDate,
    fullRunEndDate: fullRunEnd
  };
}

export function reportSummaryQuery({ movieTitle, venueCode, startDate, endDate, completeDaysOnly = false }) {
  return new URLSearchParams({
    movie: movieTitle,
    venueCode,
    startDate,
    endDate,
    ...(completeDaysOnly ? { completeDaysOnly: "1" } : {})
  });
}

export function completedReportEndDate(summaries, requestedEndDate) {
  return (Array.isArray(summaries) ? summaries : [])
    .map((summary) => summary?.endDate)
    .filter(Boolean)
    .sort()[0] || requestedEndDate;
}

export function movieReportRefreshKey(movie, range, latestCompletedDate = "") {
  if (!movie?.title || !range?.startDate || !range?.endDate) return "";
  return [
    movie.title,
    "full",
    range.startDate,
    range.endDate,
    latestCompletedDate || "no-completed-date"
  ].join("|");
}

export function trackedReportDays(summaries) {
  const dates = new Set();
  for (const summary of Array.isArray(summaries) ? summaries : []) {
    for (const day of summary?.days || []) {
      if (day?.date && Number(day.screenedShows || 0) > 0) dates.add(day.date);
    }
  }
  return dates.size;
}

function isoDayDistance(startDate, endDate) {
  const start = new Date(`${startDate}T12:00:00Z`).getTime();
  const end = new Date(`${endDate}T12:00:00Z`).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.round((end - start) / 86_400_000);
}

export function buildMovieDailyTrend(summaries, movie = {}, range = {}) {
  const days = new Map();
  for (const summary of Array.isArray(summaries) ? summaries : []) {
    for (const day of summary?.days || []) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day?.date || ""))) continue;
      const current = days.get(day.date) || {
        date: day.date,
        theatresByCode: new Map(),
        ...emptyTotals()
      };
      addTotals(current, day);
      for (const venue of day?.venues || []) {
        if (!venue?.code) continue;
        const theatre = current.theatresByCode.get(venue.code) || {
          code: venue.code,
          name: venue.name || venue.code,
          ...emptyTotals()
        };
        addTotals(theatre, venue);
        current.theatresByCode.set(venue.code, theatre);
      }
      days.set(day.date, current);
    }
  }

  const availableDates = Array.from(days.keys()).sort();
  const startDate = range.startDate || availableDates[0];
  const endDate = range.endDate || availableDates.at(-1);
  if (!startDate || !endDate || startDate > endDate) return [];

  const ordered = [];
  for (let date = startDate; date && date <= endDate; date = addIsoDays(date, 1)) {
    const current = days.get(date) || {
      date,
      theatresByCode: new Map(),
      ...emptyTotals()
    };
    const { theatresByCode, ...day } = current;
    ordered.push({
      ...day,
      theatres: Array.from(theatresByCode.values()).sort((left, right) =>
        right.collectionPaise - left.collectionPaise
        || right.screenedShows - left.screenedShows
        || left.name.localeCompare(right.name)
      )
    });
  }

  const dayOneDate = movie?.dayOneDate || movie?.firstTrackedDate || ordered[0]?.date;
  const premiereDate = movie?.premiereDate;

  const result = ordered.map((day) => {
    const runDay = dayOneDate ? isoDayDistance(dayOneDate, day.date) : null;
    const premiere = Boolean(premiereDate && day.date === premiereDate && day.date < dayOneDate);
    const dayNumber = !premiere && Number.isInteger(runDay) && runDay >= 0 ? runDay + 1 : null;
    return {
      ...day,
      label: premiere ? "Premiers" : dayNumber ? `Day ${dayNumber}` : "Premiers",
      dayNumber,
      isPremiere: premiere,
      weekNumber: null,
      cumulativeCollectionPaise: null
    };
  });

  for (const day of result) {
    if (!day.dayNumber || day.dayNumber % 7 !== 0) continue;
    const weekNumber = day.dayNumber / 7;
    day.weekNumber = weekNumber;
    day.cumulativeCollectionPaise = result.reduce((total, candidate) => {
      if (candidate.isPremiere) return total + candidate.collectionPaise;
      if (!candidate.dayNumber || candidate.dayNumber > day.dayNumber) return total;
      return total + candidate.collectionPaise;
    }, 0);
  }

  return result;
}

export function screenedDaysLabel(screenedDays, hasPremiere = false) {
  const days = Math.max(0, Number(screenedDays || 0));
  if (!hasPremiere || days === 0) return whole.format(days);
  if (days === 1) return "Premiers";
  return `Premiers + ${whole.format(days - 1)}`;
}

export function buildReportModel(summaries, groupBy = "theatre", sortBy = "tickets") {
  const source = Array.isArray(summaries) ? summaries : [];
  const totals = source.reduce((result, summary) => addTotals(result, summary?.total), emptyTotals());
  const rows = new Map();

  function addRow(key, label, values, detail) {
    const current = rows.get(key) || { key, label, ...emptyTotals(), details: new Map() };
    addTotals(current, values);
    if (detail) {
      const detailKey = normalizedLabel(detail.label);
      const currentDetail = current.details.get(detailKey) || {
        key: `${key}-${detailKey}`,
        label: detail.label,
        ...emptyTotals()
      };
      addTotals(currentDetail, detail);
      current.details.set(detailKey, currentDetail);
    }
    rows.set(key, current);
  }

  for (const summary of source) {
    if (groupBy === "date") {
      for (const day of summary?.days || []) addRow(day.date, day.date, day);
      continue;
    }

    for (const venue of summary?.venues || []) {
      if (groupBy === "theatre") {
        addRow(venue.code, venue.name, venue);
        for (const movie of venue.movies || []) {
          const row = rows.get(venue.code);
          const detailKey = normalizedLabel(movie.title);
          const currentDetail = row.details.get(detailKey) || {
            key: `${venue.code}-${detailKey}`,
            label: movie.title,
            ...emptyTotals()
          };
          addTotals(currentDetail, movie);
          row.details.set(detailKey, currentDetail);
        }
      } else {
        for (const movie of venue.movies || []) {
          const key = normalizedLabel(movie.title);
          addRow(key, movie.title, movie, { ...movie, label: venue.name });
        }
      }
    }
  }

  const sortKeys = {
    tickets: "ticketsSold",
    gross: "collectionPaise",
    shows: "screenedShows"
  };
  const sortKey = sortKeys[sortBy] || sortKeys.tickets;
  const resultRows = Array.from(rows.values()).map((row) => ({
    ...row,
    details: Array.from(row.details.values()).sort((left, right) =>
      right.collectionPaise - left.collectionPaise || left.label.localeCompare(right.label)
    )
  }));
  resultRows.sort((left, right) => right[sortKey] - left[sortKey] || left.label.localeCompare(right.label));

  return { totals, rows: resultRows, groupBy, sortBy };
}

export function reportText({ startDate, endDate, title = "MPLTalkies report", model }) {
  const lines = [
    `${title} — ${startDate} to ${endDate}`,
    `Shows: ${whole.format(model.totals.screenedShows)} · Tickets: ${whole.format(model.totals.ticketsSold)} · Gross: ${money.format(model.totals.collectionPaise / 100)}`,
    ""
  ];
  for (const row of model.rows) {
    lines.push(`${row.label} — ${whole.format(row.screenedShows)} shows · ${whole.format(row.ticketsSold)} tickets · ${money.format(row.collectionPaise / 100)}`);
  }
  return lines.join("\n");
}

function csvCell(value) {
  return `"${String(value ?? "").replaceAll('"', '""')}"`;
}

export function reportCsv(model) {
  const lines = [["Name", "Shows", "Captured", "Tickets", "Gross (INR)"]];
  for (const row of model.rows) {
    lines.push([
      row.label,
      row.screenedShows,
      row.capturedShows,
      row.ticketsSold,
      (row.collectionPaise / 100).toFixed(0)
    ]);
  }
  return lines.map((line) => line.map(csvCell).join(",")).join("\n");
}

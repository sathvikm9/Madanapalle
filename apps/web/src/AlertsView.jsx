import { useCallback, useEffect, useState } from "react";
import { alertsStatusUrl, describeHealth, loadAlertsStatus, theatreName } from "./alerts.js";

const when = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" });
const BOT = import.meta.env.VITE_ALERTS_BOT || "MPLAlertsbot";
const REFRESH_MS = 2 * 60_000;

function niceDay(iso) {
  return day.format(new Date(`${iso}T12:00:00+05:30`));
}

function ago(iso, now) {
  if (!iso) return "never";
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : when.format(new Date(iso));
}

function HealthCard({ label, health, now }) {
  const status = describeHealth(health, now);
  return (
    <div className={`alerts-health alerts-health--${status.tone}`}>
      <span className="alerts-health__dot" aria-hidden="true" />
      <div>
        <strong>{label}</strong>
        <p>{status.text}</p>
        <p className="alerts-muted">Last good check {ago(health?.lastOkAt, now)}</p>
      </div>
    </div>
  );
}

function WatchCard({ watch }) {
  const byTheatre = new Map();
  for (const opening of watch.openings) {
    if (!byTheatre.has(opening.venueCode)) byTheatre.set(opening.venueCode, []);
    byTheatre.get(opening.venueCode).push(opening);
  }
  const theatres = [...byTheatre.entries()];
  return (
    <article className="alerts-watch">
      <header className="alerts-watch__head">
        <div>
          <h3>{watch.matchedTitle || watch.name}</h3>
          {watch.matchedTitle && watch.matchedTitle !== watch.name && <p className="alerts-muted">Watching “{watch.name}”</p>}
        </div>
        <span className={`alerts-pill ${theatres.length ? "alerts-pill--open" : ""}`}>
          {theatres.length ? `Open at ${theatres.length} theatre${theatres.length === 1 ? "" : "s"}` : "Waiting"}
        </span>
      </header>
      {theatres.length ? (
        <div className="alerts-openings" role="table" aria-label={`${watch.name} open shows`}>
          {theatres.map(([code, openings]) => (
            <div className="alerts-openings__row" role="row" key={code}>
              <span className="alerts-openings__theatre" role="cell">{theatreName(code)}</span>
              <span role="cell" className="alerts-openings__dates">
                {openings.map((opening) => (
                  <span key={opening.date} className="alerts-date">
                    <b>{niceDay(opening.date)}</b> {opening.times.join(", ")}
                  </span>
                ))}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p className="alerts-muted">Not open at any Madanapalle theatre yet. You'll get a Telegram alert the moment it is.</p>
      )}
    </article>
  );
}

export default function AlertsView() {
  const [status, setStatus] = useState(null);
  const [state, setState] = useState("loading");
  const [now, setNow] = useState(Date.now());

  const refresh = useCallback(async () => {
    try {
      const result = await loadAlertsStatus();
      setStatus(result);
      setState(result ? "ready" : "empty");
    } catch {
      setState((current) => (current === "ready" ? "ready" : "error"));
    }
    setNow(Date.now());
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    const onVisible = () => { if (document.visibilityState === "visible") refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [refresh]);

  const active = status?.watches?.filter((watch) => watch.active) || [];
  const stopped = status?.watches?.filter((watch) => !watch.active) || [];

  return (
    <section className="alerts" aria-labelledby="alerts-title">
      <div className="alerts__intro">
        <div>
          <h1 id="alerts-title">Booking alerts</h1>
          <p>Get a Telegram alert when a movie's bookings open at any of the 6 Madanapalle theatres.</p>
        </div>
        <div className="alerts-how">
          <strong>Add a movie</strong>
          <p>Send its name to the {BOT ? <a href={`https://t.me/${BOT}`} target="_blank" rel="noreferrer">@{BOT}</a> : "alerts"} Telegram bot, for example <code>Peddi</code>. <code>/list</code> shows your movies, <code>/stop 2</code> stops one.</p>
        </div>
      </div>

      {state === "loading" && <div className="notice">Loading alerts status…</div>}
      {state === "error" && <div className="notice notice--error"><strong>Couldn't load the alerts status.</strong> <button onClick={refresh}>Try again</button></div>}
      {state === "empty" && (
        <div className="notice">The alerts checker hasn't published anything yet. Once it's running on the server, its watchlist and status appear here.</div>
      )}

      {status && (
        <>
          <div className="alerts-healthgrid">
            <HealthCard label="BookMyShow (5 theatres)" health={status.health?.bms} now={now} />
            <HealthCard label="District (Sai Chitra)" health={status.health?.district} now={now} />
          </div>

          <h2 className="alerts-heading">Watching</h2>
          {active.length ? active.map((watch) => <WatchCard watch={watch} key={watch.id} />)
            : <p className="alerts-muted">No movies on the watchlist. Send a movie name to the Telegram bot to start.</p>}

          {Boolean(status.cityMovies?.length) && (
            <>
              <h2 className="alerts-heading">Bookable in Madanapalle now</h2>
              <p className="alerts-chips">{status.cityMovies.map((movie) => <span key={movie.code}>{movie.title}</span>)}</p>
              <p className="alerts-muted">From BookMyShow's city list, checked {ago(status.cityCheckedAt, now)}. Sai Chitra (District) isn't included here.</p>
            </>
          )}

          <h2 className="alerts-heading">Recent alerts</h2>
          {status.alerts?.length ? (
            <ol className="alerts-log">
              {status.alerts.slice(0, 20).map((alert, index) => (
                <li key={`${alert.at}-${index}`}><time dateTime={alert.at}>{when.format(new Date(alert.at))}</time><pre>{alert.text}</pre></li>
              ))}
            </ol>
          ) : <p className="alerts-muted">No alerts yet.</p>}

          {Boolean(stopped.length) && <p className="alerts-muted">Stopped this week: {stopped.map((watch) => watch.name).join(", ")}.</p>}
          <p className="alerts-muted alerts-source">Updated {ago(status.generatedAt, now)} · <a href={alertsStatusUrl()} target="_blank" rel="noreferrer">raw data</a></p>
        </>
      )}
    </section>
  );
}

import { useCallback, useEffect, useState } from "react";
import {
  addExtraName, addMovie, alertsStatusUrl, answerMatch, checkOwnerKey, describeHealth, describeSchedule, loadAlertsStatus,
  readOwnerKey, removeExtraName, removeMovie, saveOwnerKey, setKeepWatching, setMovieDate, siteName, theatreName
} from "./alerts.js";

const when = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" });
const BOT = import.meta.env.VITE_ALERTS_BOT || "MPLAlertsbot";
const REFRESH_MS = 60_000;

const niceDay = (iso) => day.format(new Date(`${iso}T12:00:00+05:30`));
const indiaToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

function ago(iso, now) {
  if (!iso) return "never";
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : when.format(new Date(iso));
}

function HealthCard({ label, health, now, live, watching }) {
  const status = watching ? describeHealth(health, now, live) : { tone: "idle", text: "Not checking: no movies on the watchlist" };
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

function OwnerKeyPanel({ ownerKey, onUnlock, onLock }) {
  const [value, setValue] = useState("");
  const [state, setState] = useState({ busy: false, error: "" });
  if (ownerKey) {
    return (
      <div className="alerts-owner alerts-owner--on">
        <span>Editing unlocked on this device.</span>
        <button type="button" className="alerts-link" onClick={onLock}>Lock</button>
      </div>
    );
  }
  async function submit(event) {
    event.preventDefault();
    if (!value.trim()) return;
    setState({ busy: true, error: "" });
    try {
      await checkOwnerKey(value.trim());
      onUnlock(value.trim());
      setValue("");
      setState({ busy: false, error: "" });
    } catch (error) {
      setState({ busy: false, error: error.message });
    }
  }
  return (
    <form className="alerts-owner" onSubmit={submit}>
      <label htmlFor="alerts-owner-key">Owner key</label>
      <div className="alerts-inline">
        <input id="alerts-owner-key" type="password" autoComplete="current-password" value={value} onChange={(event) => setValue(event.target.value)} placeholder="Enter to add or remove movies" />
        <button type="submit" disabled={state.busy || !value.trim()}>{state.busy ? "Checking…" : "Unlock"}</button>
      </div>
      {state.error && <p className="alerts-error" role="alert">{state.error}</p>}
    </form>
  );
}

function AddMovieForm({ onAdd }) {
  const [any, setAny] = useState(false);
  const [name, setName] = useState("");
  const [date, setDate] = useState("");
  const [keep, setKeep] = useState(false);
  const [state, setState] = useState({ busy: false, error: "" });
  const ready = any ? Boolean(date) : Boolean(name.trim());
  async function submit(event) {
    event.preventDefault();
    if (!ready) return;
    setState({ busy: true, error: "" });
    const error = await onAdd({ name: any ? "" : name.trim(), date, keep, any });
    setState({ busy: false, error: error || "" });
    if (!error) { setName(""); setDate(""); setKeep(false); setAny(false); }
  }
  return (
    <form className="alerts-add" onSubmit={submit}>
      <div className="alerts-modes" role="radiogroup" aria-label="What to watch">
        <label className="alerts-check"><input type="radio" name="alerts-mode" checked={!any} onChange={() => setAny(false)} /> A movie by name</label>
        <label className="alerts-check"><input type="radio" name="alerts-mode" checked={any} onChange={() => setAny(true)} /> Any movie on a date</label>
      </div>
      <div className="alerts-inline">
        {!any && <input id="alerts-movie" value={name} onChange={(event) => setName(event.target.value)} placeholder="Movie name, for example Peddi" maxLength={80} autoComplete="off" aria-label="Movie name" />}
        <input type="date" className={`alerts-dateinput ${any ? "alerts-dateinput--wide" : ""}`} aria-label={any ? "Date to watch" : "Release date (optional)"} value={date} min={indiaToday()} onChange={(event) => setDate(event.target.value)} required={any} />
        <button type="submit" disabled={state.busy || !ready}>{state.busy ? "Adding…" : "Add"}</button>
      </div>
      {any ? (
        <p className="alerts-muted">Every movie that opens bookings for this date at any of the 6 theatres sends a Telegram alert, including a second or third movie at the same theatre. It stops by itself after the date.</p>
      ) : (
        <>
          <label className="alerts-check">
            <input type="checkbox" checked={keep} onChange={(event) => setKeep(event.target.checked)} />
            Keep watching after the first theatre opens (it may open at more theatres later)
          </label>
          <p className="alerts-muted">It checks all 6 Madanapalle theatres right away. You'll get a Telegram alert when bookings open; without the tick it stops after the first theatre. With a release date, only that date is checked and alerted, which also lets it check more often.</p>
        </>
      )}
      {state.error && <p className="alerts-error" role="alert">{state.error}</p>}
    </form>
  );
}

function PendingMatch({ match, canEdit, onAnswer }) {
  const [busy, setBusy] = useState(false);
  const detail = [match.language, match.format].filter(Boolean).join(" ");
  async function answer(yes) {
    setBusy(true);
    await onAnswer(match.code, yes);
    setBusy(false);
  }
  return (
    <div className="alerts-pending">
      <p><strong>Is this your movie?</strong> “{match.title}”{detail ? ` · ${detail}` : ""} on {siteName(match.site)}, {theatreName(match.venueCode)} · {niceDay(match.date)}</p>
      {canEdit ? (
        <div className="alerts-pending__actions">
          <button type="button" disabled={busy} onClick={() => answer(true)}>Yes, that's it</button>
          <button type="button" className="alerts-secondary" disabled={busy} onClick={() => answer(false)}>No, different movie</button>
        </div>
      ) : <p className="alerts-muted">Unlock editing to answer.</p>}
    </div>
  );
}

function ReleaseDate({ watch, canEdit, onSetDate }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(watch.releaseDate || "");
  const [state, setState] = useState({ busy: false, error: "" });
  async function save(date) {
    setState({ busy: true, error: "" });
    const error = await onSetDate(watch.id, date);
    setState({ busy: false, error: error || "" });
    if (!error) setEditing(false);
  }
  if (editing) {
    return (
      <form className="alerts-release" onSubmit={(event) => { event.preventDefault(); if (value) save(value); }}>
        <div className="alerts-inline">
          <input type="date" className="alerts-dateinput" aria-label={`Release date for ${watch.name}`} value={value} min={indiaToday()} onChange={(event) => setValue(event.target.value)} />
          <button type="submit" disabled={state.busy || !value}>Save date</button>
          <button type="button" className="alerts-linkbutton" onClick={() => setEditing(false)}>Cancel</button>
        </div>
        {state.error && <p className="alerts-error" role="alert">{state.error}</p>}
      </form>
    );
  }
  return (
    <div className="alerts-release">
      <p className="alerts-muted">
        {watch.anyMovie ? <>Every movie opening for <b>{niceDay(watch.releaseDate)}</b> at all 6 theatres.</> : watch.releaseDate ? <>Checking only <b>{niceDay(watch.releaseDate)}</b> at all 6 theatres.</> : "Checking every open date."}
      </p>
      {canEdit && (
        <div className="alerts-release__actions">
          <button type="button" className="alerts-linkbutton" onClick={() => { setValue(watch.releaseDate || ""); setEditing(true); }}>{watch.releaseDate ? "Change date" : "Set release date"}</button>
          {watch.releaseDate && !watch.anyMovie && <button type="button" className="alerts-linkbutton" disabled={state.busy} onClick={() => save("")}>Check every date</button>}
        </div>
      )}
      {state.error && <p className="alerts-error" role="alert">{state.error}</p>}
    </div>
  );
}

function KeepWatching({ watch, canEdit, onSetKeep }) {
  const [busy, setBusy] = useState(false);
  async function toggle(event) {
    setBusy(true);
    await onSetKeep(watch.id, event.target.checked);
    setBusy(false);
  }
  if (!canEdit) return <p className="alerts-muted">{watch.keepWatching ? "Keeps watching after the first theatre opens." : "Stops after the first theatre opens."}</p>;
  return (
    <label className="alerts-check alerts-check--card">
      <input type="checkbox" checked={watch.keepWatching} disabled={busy} onChange={toggle} />
      Keep watching after the first theatre opens
    </label>
  );
}

function WatchCard({ watch, canEdit, onRemove, onAddName, onRemoveName, onAnswer, onSetDate, onSetKeep }) {
  const [extra, setExtra] = useState("");
  const [error, setError] = useState("");
  const byTheatre = new Map();
  for (const opening of watch.openings) {
    if (!byTheatre.has(opening.venueCode)) byTheatre.set(opening.venueCode, []);
    byTheatre.get(opening.venueCode).push(opening);
  }
  const theatres = [...byTheatre.entries()];
  const movieCount = new Set(watch.openings.map((opening) => opening.title)).size;
  const checking = !watch.baselined;
  async function addName(event) {
    event.preventDefault();
    if (!extra.trim()) return;
    const problem = await onAddName(watch.id, extra.trim());
    setError(problem || "");
    if (!problem) setExtra("");
  }
  return (
    <article className="alerts-watch">
      <header className="alerts-watch__head">
        <div>
          <h3>{watch.anyMovie ? `Any movie · ${niceDay(watch.releaseDate)}` : watch.matchedTitle || watch.name}</h3>
          {!watch.anyMovie && (
            <p className="alerts-muted">
              Watching “{watch.name}”{watch.aliases.length ? `, also “${watch.aliases.join("”, “")}”` : ""}
            </p>
          )}
        </div>
        <div className="alerts-watch__side">
          <span className={`alerts-pill ${theatres.length ? "alerts-pill--open" : ""}`}>
            {checking ? "Checking…" : watch.anyMovie && theatres.length ? `${movieCount} movie${movieCount === 1 ? "" : "s"} open` : theatres.length ? `Open at ${theatres.length} theatre${theatres.length === 1 ? "" : "s"}` : "Waiting"}
          </span>
          {canEdit && <button type="button" className="alerts-remove" onClick={() => onRemove(watch)}>Remove</button>}
        </div>
      </header>

      <ReleaseDate watch={watch} canEdit={canEdit} onSetDate={onSetDate} />
      {!watch.anyMovie && <KeepWatching watch={watch} canEdit={canEdit} onSetKeep={onSetKeep} />}

      {watch.pending.map((match) => <PendingMatch key={match.code} match={match} canEdit={canEdit} onAnswer={(code, yes) => onAnswer(watch.id, code, yes)} />)}

      {theatres.length ? (
        <div className="alerts-openings" role="table" aria-label={`${watch.name} open shows`}>
          {theatres.map(([code, openings]) => (
            <div className="alerts-openings__row" role="row" key={code}>
              <span className="alerts-openings__theatre" role="cell">{theatreName(code)}</span>
              <span role="cell" className="alerts-openings__dates">
                {openings.map((opening) => (
                  <span key={`${opening.date}|${opening.title}`} className="alerts-date"><b>{watch.anyMovie ? opening.title : niceDay(opening.date)}</b> {opening.times.join(", ")}</span>
                ))}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p className="alerts-muted">{checking ? "First check of all 6 theatres is running." : watch.anyMovie ? "Nothing open for this date yet. You'll get a Telegram alert for each movie that opens." : "Not open at any Madanapalle theatre yet. You'll get a Telegram alert the moment it is."}</p>
      )}

      {Boolean(watch.confirmed.length) && (
        <p className="alerts-muted alerts-codes">Following: {watch.confirmed.map((entry) => `${siteName(entry.site)} ${entry.code}${entry.language || entry.format ? ` (${[entry.language, entry.format].filter(Boolean).join(" ")})` : ""}`).join(" · ")}</p>
      )}

      {canEdit && !watch.anyMovie && (
        <div className="alerts-extra">
          {watch.aliases.map((alias) => (
            <span key={alias} className="alerts-chip">{alias}<button type="button" aria-label={`Remove the name ${alias}`} onClick={() => onRemoveName(watch.id, alias)}>×</button></span>
          ))}
          <form className="alerts-inline" onSubmit={addName}>
            <input value={extra} onChange={(event) => setExtra(event.target.value)} placeholder="Another name it may be listed as" maxLength={80} aria-label={`Another name for ${watch.name}`} />
            <button type="submit" className="alerts-secondary" disabled={!extra.trim()}>Add name</button>
          </form>
          {error && <p className="alerts-error" role="alert">{error}</p>}
        </div>
      )}
    </article>
  );
}

export default function AlertsView() {
  const [status, setStatus] = useState(null);
  const [state, setState] = useState("loading");
  const [now, setNow] = useState(Date.now());
  const [ownerKey, setOwnerKey] = useState(readOwnerKey);
  const [notice, setNotice] = useState("");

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

  // A movie being checked for the first time: look again soon instead of waiting a minute.
  const firstCheckRunning = status?.watches?.some((watch) => watch.active && !watch.baselined);
  useEffect(() => {
    if (!firstCheckRunning) return undefined;
    const timer = setTimeout(refresh, 8_000);
    return () => clearTimeout(timer);
  }, [firstCheckRunning, status, refresh]);

  const canEdit = Boolean(ownerKey) && status?.live !== false;

  // Runs an action; returns an error message for the form, or "" when it worked.
  async function act(work, success) {
    try {
      const result = await work();
      if (result?.state) setStatus({ ...result.state, live: true });
      if (success) setNotice(success);
      setNow(Date.now());
      return "";
    } catch (error) {
      if (error.status === 401) { saveOwnerKey(""); setOwnerKey(""); }
      return error.message;
    }
  }

  const unlock = (key) => { saveOwnerKey(key); setOwnerKey(key); };
  const lock = () => { saveOwnerKey(""); setOwnerKey(""); };
  const onAdd = ({ name, date, keep, any }) => act(
    () => addMovie(ownerKey, name, { releaseDate: date, keepWatching: keep, anyMovie: any }),
    any ? `Watching any movie for ${niceDay(date)}. Checking all 6 theatres now.` : `Added “${name}”${date ? ` for ${niceDay(date)}` : ""}. Checking all 6 theatres now.`
  );
  const onSetKeep = (id, keep) => act(() => setKeepWatching(ownerKey, id, keep), keep ? "Keeps watching after the first theatre opens." : "Stops after the first theatre opens.");
  const onSetDate = (id, date) => act(() => setMovieDate(ownerKey, id, date), date ? `Checking only ${niceDay(date)}.` : "Checking every open date.");
  const onRemove = async (watch) => {
    if (!window.confirm(`Stop watching ${watch.name}?`)) return;
    const error = await act(() => removeMovie(ownerKey, watch.id), `Stopped watching ${watch.name}.`);
    if (error) setNotice(error);
  };
  const onAddName = (id, name) => act(() => addExtraName(ownerKey, id, name), `Added the name “${name}”.`);
  const onRemoveName = async (id, name) => { const error = await act(() => removeExtraName(ownerKey, id, name)); if (error) setNotice(error); };
  const onAnswer = async (id, code, yes) => {
    const error = await act(() => answerMatch(ownerKey, id, code, yes), yes ? "Got it. Alerts now follow that exact movie." : "Got it. That movie is ignored from now on.");
    if (error) setNotice(error);
  };

  const active = status?.watches?.filter((watch) => watch.active) || [];
  // Don't list a stopped movie that's being watched again.
  const activeNames = new Set(active.map((watch) => watch.name.toLowerCase()));
  const stopped = (status?.watches?.filter((watch) => !watch.active) || []).filter((watch) => !activeNames.has(watch.name.toLowerCase()));

  return (
    <section className="alerts" aria-labelledby="alerts-title">
      <div className="alerts__intro">
        <div>
          <h1 id="alerts-title">Booking alerts</h1>
          <p>Add a movie and get a Telegram alert when its bookings open at any of the 6 Madanapalle theatres. Alerts go to <a href={`https://t.me/${BOT}`} target="_blank" rel="noreferrer">@{BOT}</a>.</p>
        </div>
        <OwnerKeyPanel ownerKey={ownerKey} onUnlock={unlock} onLock={lock} />
      </div>

      {notice && <div className="notice alerts-notice" role="status">{notice} <button type="button" onClick={() => setNotice("")}>Dismiss</button></div>}
      {state === "loading" && <div className="notice">Loading alerts…</div>}
      {state === "error" && <div className="notice notice--error"><strong>Couldn't load the alerts.</strong> <button onClick={refresh}>Try again</button></div>}
      {state === "empty" && <div className="notice">The alerts service hasn't started yet.</div>}
      {status && status.live === false && <div className="notice">Showing the last saved copy: the alerts service didn't answer. Adding and removing movies needs it.</div>}

      {ownerKey && status?.live !== false && <AddMovieForm onAdd={onAdd} />}

      {status && (
        <>
          <h2 className="alerts-heading">Your alerts</h2>
          {active.length ? active.map((watch) => (
            <WatchCard key={watch.id} watch={watch} canEdit={canEdit} onRemove={onRemove} onAddName={onAddName} onRemoveName={onRemoveName} onAnswer={onAnswer} onSetDate={onSetDate} onSetKeep={onSetKeep} />
          )) : <p className="alerts-muted">No movies on the watchlist. {ownerKey ? "Add one above." : "Unlock editing to add one."}</p>}

          <div className="alerts-healthgrid">
            <HealthCard label="BookMyShow (5 theatres)" health={status.health?.bms} now={now} live={status.live} watching={active.length > 0} />
            <HealthCard label="District (Sai Chitra)" health={status.health?.district} now={now} live={status.live} watching={active.length > 0} />
          </div>

          {active.length > 0 && status.live !== false && describeSchedule(status.schedule, now) && (
            <p className="alerts-muted alerts-schedule">{describeSchedule(status.schedule, now).text}</p>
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
          <p className="alerts-muted alerts-source">{status.live ? "Live" : "Saved copy"} · updated {ago(status.generatedAt, now)} · <a href={alertsStatusUrl()} target="_blank" rel="noreferrer">saved data</a></p>
        </>
      )}
    </section>
  );
}

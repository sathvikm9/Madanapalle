from __future__ import annotations

import asyncio
import hashlib
import hmac
import html as html_module
import json
import os
import re
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlparse

import httpx
from fastapi import FastAPI, HTTPException
from playwright.async_api import Browser, BrowserContext, Page, async_playwright

RUNNER_ID = os.environ.get("BOOKING_RUNNER_ID", "google-cloud-run")
MAX_RUN_SECONDS = min(70, max(20, int(os.environ.get("BOOKING_MONITOR_MAX_SECONDS", "55"))))
SCAN_CONCURRENCY = min(4, max(1, int(os.environ.get("BOOKING_MONITOR_CONCURRENCY", "3"))))
BLOCKED_RESOURCE_TYPES = {"image", "media", "font"}
CHALLENGE_MARKERS = ("cf-chl-", "just a moment", "attention required", "access denied")
BMS_HOME = "https://in.bookmyshow.com/explore/home/madanapalle"


class MonitorError(Exception):
    def __init__(self, message: str, code: str = "monitor_error") -> None:
        super().__init__(message)
        self.code = code


def settings() -> tuple[str, str]:
    base = os.environ.get("MONITOR_API_BASE", "").rstrip("/")
    secret = os.environ.get("BOOKING_RUNNER_SECRET", "")
    if not base.startswith("https://"):
        raise RuntimeError("MONITOR_API_BASE must be an HTTPS URL")
    if len(secret) < 32:
        raise RuntimeError("BOOKING_RUNNER_SECRET must contain at least 32 characters")
    return base, secret


def canonical_request(timestamp: str, method: str, pathname: str, body: str = "") -> str:
    return f"{timestamp}\n{method.upper()}\n{pathname}\n{body}"


def signed_headers(secret: str, method: str, pathname: str, body: str = "") -> dict[str, str]:
    timestamp = str(int(time.time()))
    message = canonical_request(timestamp, method, pathname, body).encode()
    signature = hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()
    return {
        "x-mpl-timestamp": timestamp,
        "x-mpl-signature": signature,
        "content-type": "application/json",
        "user-agent": "MPLTalkies-Booking-Monitor/1.0",
    }


class WorkerClient:
    def __init__(self, base: str, secret: str) -> None:
        self.base = base
        self.secret = secret
        self.http = httpx.AsyncClient(timeout=httpx.Timeout(20.0))

    async def close(self) -> None:
        await self.http.aclose()

    async def plan(self) -> dict[str, Any]:
        path = "/api/internal/booking-runner/plan"
        response = await self.http.get(self.base + path, headers=signed_headers(self.secret, "GET", path))
        response.raise_for_status()
        value = response.json()
        if not isinstance(value.get("targets"), list):
            raise MonitorError("Cloudflare returned an invalid scan plan", "invalid_plan")
        if datetime.fromisoformat(value["expiresAt"].replace("Z", "+00:00")) <= datetime.now(timezone.utc):
            raise MonitorError("Cloudflare returned an expired scan plan", "expired_plan")
        return value

    async def submit(self, payload: dict[str, Any]) -> dict[str, Any]:
        path = "/api/internal/booking-runner/results"
        body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
        response = await self.http.post(
            self.base + path,
            content=body.encode(),
            headers=signed_headers(self.secret, "POST", path, body),
        )
        response.raise_for_status()
        return response.json()


def extract_json_after_marker(text: str, marker: str) -> dict[str, Any]:
    position = text.find(marker)
    if position < 0:
        raise MonitorError("Schedule state was not found", "verification_or_schema_changed")
    start = text.find("{", position)
    if start < 0:
        raise MonitorError("Schedule state was incomplete", "schema_changed")
    try:
        value, _ = json.JSONDecoder().raw_decode(text[start:])
    except json.JSONDecodeError as error:
        raise MonitorError("Schedule state was invalid JSON", "schema_changed") from error
    if not isinstance(value, dict):
        raise MonitorError("Schedule state was not an object", "schema_changed")
    return value


def parse_bms_schedule(page_html: str, venue_code: str, show_date: str) -> list[dict[str, str]]:
    state = extract_json_after_marker(page_html, "window.__INITIAL_STATE__")
    date_code = show_date.replace("-", "")
    queries = state.get("venueShowtimesFunctionalApi", {}).get("queries", {})
    query = queries.get(f"getShowtimesByVenue-{venue_code}-{date_code}")
    if query is None:
        query = next((value for key, value in queries.items() if venue_code in key and date_code in key), None)
    details = (query or {}).get("data", {}).get("showDetailsTransformed")
    if not isinstance(details, dict):
        # A valid theatre page with no requested-date payload means bookings
        # are not open yet. It is different from a verification page.
        return []
    shows: list[dict[str, str]] = []
    for event in details.get("Event", []):
        for child in event.get("ChildEvents", []):
            for show in child.get("ShowTimes", []):
                event_code = str(child.get("EventCode") or "").strip().upper()
                session_id = str(show.get("SessionId") or "").strip()
                label = str(show.get("ShowTime") or "").strip()
                title = str(event.get("EventTitle") or child.get("EventName") or "").strip()
                if event_code and session_id and label and title:
                    shows.append({"eventCode": event_code, "movieTitle": title, "showTimeLabel": label})
    return shows


def district_next_data(page_html: str) -> dict[str, Any]:
    match = re.search(r'<script[^>]+id=["\']__NEXT_DATA__["\'][^>]*>([\s\S]*?)</script>', page_html, re.I)
    if not match:
        raise MonitorError("District schedule state was not found", "verification_or_schema_changed")
    try:
        return json.loads(html_module.unescape(match.group(1)))
    except json.JSONDecodeError as error:
        raise MonitorError("District schedule state was invalid JSON", "schema_changed") from error


def district_payload(state: dict[str, Any], cinema_id: str, show_date: str) -> dict[str, Any] | None:
    page_props = state.get("props", {}).get("pageProps", {})
    sources = (
        page_props.get("initialState", {}).get("movies", {}).get("cinemaSessions"),
        page_props.get("data", {}).get("serverState", {}).get("cinemaSessions"),
        page_props.get("initialState", {}).get("cinemaSessions"),
    )
    key = f"{cinema_id}{show_date}"
    for source in sources:
        if not isinstance(source, dict):
            continue
        if isinstance(source.get(key), dict):
            return source[key]
        for item in source.values():
            if not isinstance(item, dict) or str(item.get("meta", {}).get("cinema", {}).get("id", "")) != cinema_id:
                continue
            sessions = item.get("pageData", {}).get("sessions", [])
            if any(str(session.get("showDate") or "") == show_date for session in sessions):
                return item
    return None


def _district_time_label(session: dict[str, Any]) -> str:
    label = str(session.get("showTimeText") or "").strip()
    if label:
        return label
    value = str(session.get("showTimeISO") or session.get("showTime") or "")
    match = re.search(r"T(\d{2}):(\d{2})", value)
    if not match:
        return ""
    hour, minute = int(match.group(1)), match.group(2)
    suffix = "AM" if hour < 12 else "PM"
    return f"{12 if hour % 12 == 0 else hour % 12}:{minute} {suffix}"


def parse_district_schedule(page_html: str, cinema_id: str, show_date: str) -> list[dict[str, str]]:
    payload = district_payload(district_next_data(page_html), cinema_id, show_date)
    if payload is None:
        return []
    page_data = payload.get("pageData", {})
    arranged = page_data.get("arrangedSessions") or payload.get("arrangedSessions") or []
    groups = arranged or [{"data": (payload.get("meta", {}).get("movies") or [{}])[0], "sessions": page_data.get("sessions", [])}]
    shows: list[dict[str, str]] = []
    for group in groups:
        metadata = group.get("data") or {}
        for session in group.get("sessions") or []:
            if str(session.get("showDate") or "") != show_date:
                continue
            event_code = str(session.get("mid") or metadata.get("id") or "").strip().upper()
            title = str(group.get("entityName") or metadata.get("name") or metadata.get("label") or "").strip()
            label = _district_time_label(session)
            if event_code and title and label:
                shows.append({"eventCode": event_code, "movieTitle": title, "showTimeLabel": label})
    return shows


def assert_provider_page(page_html: str, status: int | None, provider: str) -> None:
    if status in (403, 429):
        raise MonitorError(f"{provider} returned HTTP {status}", "forbidden" if status == 403 else "rate_limited")
    if status is None or status >= 400:
        raise MonitorError(f"{provider} returned HTTP {status or 'unknown'}", "http_error")
    lowered = page_html.lower()
    if any(marker in lowered for marker in CHALLENGE_MARKERS):
        raise MonitorError(f"{provider} presented a verification page", "browser_verification_required")


class ScheduleScanner:
    def __init__(self) -> None:
        self.playwright: Any = None
        self.browser: Browser | None = None
        self.context: BrowserContext | None = None

    async def start(self) -> None:
        self.playwright = await async_playwright().start()
        self.browser = await self.playwright.chromium.launch(
            headless=True,
            args=["--disable-dev-shm-usage", "--no-sandbox"],
        )
        self.context = await self.browser.new_context(
            locale="en-IN",
            timezone_id="Asia/Kolkata",
            viewport={"width": 1365, "height": 900},
        )
        await self.context.route("**/*", self._route)

    async def _route(self, route: Any) -> None:
        request = route.request
        host = urlparse(request.url).hostname or ""
        if request.resource_type in BLOCKED_RESOURCE_TYPES or any(
            domain in host for domain in ("google-analytics", "googletagmanager", "doubleclick", "facebook")
        ):
            await route.abort()
        else:
            await route.continue_()

    async def close(self) -> None:
        if self.context:
            await self.context.close()
        if self.browser:
            await self.browser.close()
        if self.playwright:
            await self.playwright.stop()

    async def warm_bms(self) -> None:
        if not self.context:
            raise RuntimeError("Browser context is not started")
        page = await self.context.new_page()
        try:
            response = await page.goto(BMS_HOME, wait_until="domcontentloaded", timeout=18_000)
            content = await page.content()
            assert_provider_page(content, response.status if response else None, "BookMyShow")
        finally:
            await page.close()

    async def scan(self, target: dict[str, Any]) -> dict[str, Any]:
        started = time.monotonic()
        base = {
            "venueCode": target.get("venueCode"),
            "showDate": target.get("showDate"),
            "silentBaseline": bool(target.get("silentBaseline")),
        }
        if not self.context:
            return {**base, "status": "failed", "errorCode": "browser_not_started", "error": "Browser was not started"}
        page: Page = await self.context.new_page()
        try:
            response = await page.goto(str(target.get("url") or ""), wait_until="domcontentloaded", timeout=18_000)
            content = await page.content()
            provider = str(target.get("provider") or "")
            assert_provider_page(content, response.status if response else None, provider)
            if provider == "district":
                shows = parse_district_schedule(content, str(target.get("cinemaId") or ""), str(target.get("showDate")))
            elif provider == "bookmyshow":
                shows = parse_bms_schedule(content, str(target.get("venueCode")), str(target.get("showDate")))
            else:
                raise MonitorError("Unknown provider in scan plan", "invalid_provider")
            return {**base, "status": "succeeded", "shows": shows, "durationMs": round((time.monotonic() - started) * 1000)}
        except MonitorError as error:
            return {**base, "status": "failed", "errorCode": error.code, "error": str(error), "durationMs": round((time.monotonic() - started) * 1000)}
        except Exception as error:  # Playwright errors are reported, never converted to an empty schedule.
            return {**base, "status": "failed", "errorCode": "browser_error", "error": str(error)[:500], "durationMs": round((time.monotonic() - started) * 1000)}
        finally:
            await page.close()


run_lock = asyncio.Lock()


async def perform_run() -> dict[str, Any]:
    if run_lock.locked():
        raise HTTPException(status_code=409, detail="A booking-monitor run is already active")
    async with run_lock:
        base, secret = settings()
        client = WorkerClient(base, secret)
        scanner = ScheduleScanner()
        run_id = str(uuid.uuid4())
        started_at = datetime.now(timezone.utc)
        try:
            plan = await client.plan()
            targets = plan["targets"]
            await scanner.start()
            warmup_error = None
            if any(target.get("provider") == "bookmyshow" for target in targets):
                try:
                    await scanner.warm_bms()
                except Exception as error:
                    # A blocked warm-up must not prevent District or per-target audits.
                    warmup_error = str(error)[:500]
            semaphore = asyncio.Semaphore(SCAN_CONCURRENCY)

            async def limited(target: dict[str, Any]) -> dict[str, Any]:
                async with semaphore:
                    return await scanner.scan(target)

            tasks = {asyncio.create_task(limited(target)): target for target in targets}
            done, pending = await asyncio.wait(tasks, timeout=MAX_RUN_SECONDS)
            results = [task.result() for task in done]
            for task in pending:
                target = tasks[task]
                task.cancel()
                results.append({
                    "venueCode": target.get("venueCode"),
                    "showDate": target.get("showDate"),
                    "silentBaseline": bool(target.get("silentBaseline")),
                    "status": "failed",
                    "errorCode": "run_timeout",
                    "error": f"Run exceeded {MAX_RUN_SECONDS} seconds",
                })
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
            finished_at = datetime.now(timezone.utc)
            payload = {
                "runnerId": RUNNER_ID,
                "runId": run_id,
                "startedAt": started_at.isoformat().replace("+00:00", "Z"),
                "finishedAt": finished_at.isoformat().replace("+00:00", "Z"),
                "results": sorted(results, key=lambda item: (str(item.get("showDate")), str(item.get("venueCode")))),
            }
            accepted = await client.submit(payload)
            return {
                "ok": True,
                "runId": run_id,
                "planTargets": len(targets),
                "accepted": accepted,
                "warmupError": warmup_error,
            }
        finally:
            await scanner.close()
            await client.close()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    yield


app = FastAPI(title="MPLTalkies Booking Monitor", docs_url=None, redoc_url=None, lifespan=lifespan)


@app.get("/healthz")
async def health() -> dict[str, Any]:
    configured = False
    try:
        settings()
        configured = True
    except RuntimeError:
        pass
    return {"status": "ok", "runnerId": RUNNER_ID, "configured": configured}


@app.post("/run")
async def run() -> dict[str, Any]:
    try:
        return await perform_run()
    except httpx.HTTPStatusError as error:
        raise HTTPException(status_code=502, detail=f"Cloudflare coordination failed: HTTP {error.response.status_code}") from error
    except (MonitorError, RuntimeError) as error:
        raise HTTPException(status_code=502, detail=str(error)) from error

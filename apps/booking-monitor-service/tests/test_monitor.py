import hashlib
import hmac
import json

from mpltalkies_monitor.app import (
    canonical_request,
    parse_bms_schedule,
    parse_district_schedule,
    signed_headers,
)


def test_signature_matches_worker_canonical_shape(monkeypatch) -> None:
    monkeypatch.setattr("time.time", lambda: 1_797_018_000)
    secret = "runner-secret-with-at-least-thirty-two-bytes"
    body = '{"runId":"run-1"}'
    headers = signed_headers(secret, "POST", "/api/internal/booking-runner/results", body)
    canonical = canonical_request("1797018000", "POST", "/api/internal/booking-runner/results", body)
    assert headers["x-mpl-signature"] == hmac.new(secret.encode(), canonical.encode(), hashlib.sha256).hexdigest()


def test_bms_parser_extracts_only_alert_fields() -> None:
    state = {
        "venueShowtimesFunctionalApi": {
            "queries": {
                "getShowtimesByVenue-ASRM-20261212": {
                    "data": {
                        "showDetailsTransformed": {
                            "Event": [{
                                "EventTitle": "Chandramukhi",
                                "ChildEvents": [{
                                    "EventCode": "ET00301006",
                                    "ShowTimes": [{"SessionId": "9366", "ShowTime": "06:00 PM"}],
                                }],
                            }]
                        }
                    }
                }
            }
        }
    }
    html = f"<script>window.__INITIAL_STATE__ = {json.dumps(state)};</script>"
    assert parse_bms_schedule(html, "ASRM", "2026-12-12") == [{
        "eventCode": "ET00301006",
        "movieTitle": "Chandramukhi",
        "showTimeLabel": "06:00 PM",
    }]


def test_district_parser_extracts_sai_chitra_schedule() -> None:
    state = {
        "props": {
            "pageProps": {
                "initialState": {
                    "movies": {
                        "cinemaSessions": {
                            "49032026-12-13": {
                                "meta": {"cinema": {"id": 4903}},
                                "pageData": {
                                    "sessions": [{"showDate": "2026-12-13"}],
                                    "arrangedSessions": [{
                                        "entityName": "Test Movie",
                                        "data": {"id": "movie-7", "name": "Test Movie"},
                                        "sessions": [{
                                            "showDate": "2026-12-13",
                                            "mid": "movie-7",
                                            "sid": "session-1",
                                            "showTimeText": "11:00 AM",
                                        }],
                                    }],
                                },
                            }
                        }
                    }
                }
            }
        }
    }
    html = f'<script id="__NEXT_DATA__" type="application/json">{json.dumps(state)}</script>'
    assert parse_district_schedule(html, "4903", "2026-12-13") == [{
        "eventCode": "MOVIE-7",
        "movieTitle": "Test Movie",
        "showTimeLabel": "11:00 AM",
    }]

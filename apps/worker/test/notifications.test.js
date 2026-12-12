import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  acknowledgePushDelivery,
  adoptionStats,
  bookingOpeningMessage,
  dispatchNotifications,
  notificationConfig,
  processNotificationEvents,
  recordPwaInstallation,
  savePushSubscription
} from "../src/notifications.js";

test("booking-opening alerts clearly distinguish dates, movies, and added shows", () => {
  assert.deepEqual(bookingOpeningMessage({
    kind: "new_date",
    showDate: "2026-12-12",
    movies: [{ movieTitle: "Chandramukhi" }]
  }, "ASR"), {
    title: "ASR opened 12 Dec bookings",
    body: "Chandramukhi"
  });
  assert.deepEqual(bookingOpeningMessage({
    kind: "new_movie",
    showDate: "2026-12-12",
    movieTitle: "Chandramukhi",
    showTimes: ["6:00 PM"]
  }, "ASR"), {
    title: "Chandramukhi bookings opened",
    body: "ASR · 12 Dec · 6:00 PM"
  });
  assert.deepEqual(bookingOpeningMessage({
    kind: "schedule_changed",
    showDate: "2026-12-12",
    removed: [{ eventCode: "OLD", movieTitle: "Old Movie", showTime: "6:00 PM" }],
    previous: [{ eventCode: "OLD", movieTitle: "Old Movie", showTimes: ["6:00 PM"] }],
    next: [{ eventCode: "NEW", movieTitle: "New Movie", showTimes: ["6:30 PM"] }]
  }, "ASR"), {
    title: "ASR schedule changed",
    body: "12 Dec · Removed: 6:00 PM Old Movie · Added: 6:30 PM New Movie"
  });
  assert.deepEqual(bookingOpeningMessage({
    kind: "schedule_changed",
    venueName: "Mini Siddartha",
    showDate: "2026-12-12",
    removed: [{ eventCode: "METRO", movieTitle: "Metro Lover", showTime: "02:00 PM" }],
    previous: [
      { eventCode: "METRO", movieTitle: "Metro Lover", showTimes: ["02:00 PM", "11:00 AM"] },
      { eventCode: "AOT", movieTitle: "AOT - Aakasamlo Oka Tara", showTimes: ["06:00 PM", "09:00 PM"] }
    ],
    next: [
      { eventCode: "METRO", movieTitle: "Metro Lover", showTimes: ["11:00 AM"] },
      { eventCode: "AOT", movieTitle: "AOT - Aakasamlo Oka Tara", showTimes: ["06:00 PM", "09:00 PM"] }
    ]
  }, "Mini Siddartha"), {
    title: "Mini Siddartha show removed",
    body: "12 Dec · 02:00 PM Metro Lover was removed. Other shows are unchanged."
  });
});

function statementDb({ first = null } = {}) {
  const prepared = [];
  const batches = [];
  return {
    prepared,
    batches,
    prepare(sql) {
      const direct = {
        sql,
        first: async () => first,
        run: async () => ({ success: true })
      };
      return {
        ...direct,
        bind(...values) {
          const statement = {
            sql,
            values,
            first: async () => first,
            run: async () => ({ success: true })
          };
          prepared.push(statement);
          return statement;
        }
      };
    },
    async batch(statements) {
      batches.push(statements);
      return statements.map(() => ({ success: true }));
    }
  };
}

test("notification config exposes only the public VAPID key", () => {
  const config = notificationConfig({
    NOTIFICATIONS_ENABLED: "true",
    VAPID_SUBJECT: "mailto:test@example.com",
    VAPID_PUBLIC_KEY: "public-key",
    VAPID_PRIVATE_KEY: "private-key"
  });
  assert.equal(config.available, true);
  assert.equal(config.publicKey, "public-key");
  assert.equal("privateKey" in config, false);
  assert.deepEqual(config.venues.map((venue) => venue.code), ["SKMD", "SCM", "RTDM", "ASRM", "MSDR", "SUTD"]);
});

test("notification feature switch keeps configured push delivery disabled", async () => {
  const env = {
    NOTIFICATIONS_ENABLED: "false",
    VAPID_SUBJECT: "mailto:test@example.com",
    VAPID_PUBLIC_KEY: "public-key",
    VAPID_PRIVATE_KEY: "private-key"
  };
  assert.equal(notificationConfig(env).available, false);
  assert.deepEqual(
    await dispatchNotifications(null, env, new Date("2026-09-27T12:00:00Z")),
    { queued: 0, sent: 0, available: false }
  );
});

test("saving a subscription deduplicates one physical PWA and normalizes filters", async () => {
  const db = statementDb();
  const result = await savePushSubscription(db, {
    installationId: "9cb5ba9a-e47a-4cff-995f-bf27f16fb086",
    platform: "ios",
    subscription: {
      endpoint: "https://push.example/subscription",
      expirationTime: null,
      keys: { p256dh: "p256dh", auth: "auth" }
    },
    preferences: {
      venues: ["SKMD", "SKMD", "INVALID"],
      types: ["period_results", "invalid"]
    }
  }, new Date("2026-09-27T12:00:00Z"));

  assert.deepEqual(result.preferences, { venues: ["SKMD"], types: ["period_results"] });
  assert.equal(db.batches.length, 1);
  const batchSql = db.batches[0].map((statement) => statement.sql).join("\n");
  assert.match(batchSql, /INSERT INTO push_subscriptions/);
  assert.match(batchSql, /INSERT INTO pwa_installations/);
  assert.match(batchSql, /notification_enabled=1/);
});

test("standalone PWA launches are counted once per installation ID", async () => {
  const db = statementDb();
  await recordPwaInstallation(db, {
    installationId: "9cb5ba9a-e47a-4cff-995f-bf27f16fb086",
    platform: "android",
    source: "standalone_launch"
  }, new Date("2026-09-27T12:00:00Z"));
  assert.match(db.prepared[0].sql, /ON CONFLICT\(installation_id\) DO UPDATE/);
  assert.equal(db.prepared[0].values[0], "9cb5ba9a-e47a-4cff-995f-bf27f16fb086");
});

test("adoption totals expose aggregate installs and enabled devices only", async () => {
  const db = statementDb({ first: { installed_pwas: 5, notifications_enabled: 4 } });
  assert.deepEqual(await adoptionStats(db), { installedPwas: 5, notificationsEnabled: 4 });
});

test("notification dispatcher is event-driven and uses indexed pending work", () => {
  const source = fs.readFileSync(new URL("../src/notifications.js", import.meta.url), "utf8");
  assert.match(source, /FROM notification_events\s+WHERE status='pending' AND due_at<=\?/);
  assert.match(source, /FROM push_deliveries deliveries[\s\S]*deliveries\.next_attempt_at<=\?/);
  assert.doesNotMatch(source, /SELECT DISTINCT show_date FROM shows/);
  assert.match(source, /if \(!events\.length\) return \{ processed: 0, queued: 0, available: true \}/);
});

test("grouped notifications use the shared Chrome-to-server source boundary", () => {
  const source = fs.readFileSync(new URL("../src/notifications.js", import.meta.url), "utf8");
  assert.match(source, /WITH \$\{EFFECTIVE_SHOWS_CTE\}/);
  assert.match(source, /usesServerCollection\(event\.show_date\)/);
});

test("daily summary is scheduled one minute after the selected day completes", () => {
  const source = fs.readFileSync(new URL("../src/notifications.js", import.meta.url), "utf8");
  assert.match(source, /completedAt \+ DAILY_SUMMARY_GAP_MS/);
  assert.match(source, /const DAILY_SUMMARY_GAP_MS = 60_000/);
});

test("push delivery remains retryable until the device confirms it was displayed", () => {
  const source = fs.readFileSync(new URL("../src/notifications.js", import.meta.url), "utf8");
  const migration = fs.readFileSync(
    new URL("../migrations/0018_confirmed_push_delivery.sql", import.meta.url),
    "utf8"
  );
  assert.match(source, /deliveryReceipt: \{ url: receiptUrl, token: receiptToken \}/);
  assert.match(source, /Awaiting device confirmation/);
  assert.match(source, /status='sent'.*acknowledged_at=/s);
  assert.match(source, /3 \* 24 \* 60 \* 60/);
  assert.match(migration, /ADD COLUMN receipt_token TEXT/);
  assert.match(migration, /ADD COLUMN acknowledged_at TEXT/);
});

test("a valid device receipt acknowledges its matching push delivery", async () => {
  const db = statementDb();
  await acknowledgePushDelivery(db, {
    token: "83cb5728-9a86-4a86-94ae-8cc40ab53443"
  }, new Date("2026-11-09T17:12:00.000Z"));
  assert.match(db.prepared[0].sql, /status='sent'/);
  assert.match(db.prepared[0].sql, /acknowledged_at=/);
  assert.equal(db.prepared[0].values[2], "83cb5728-9a86-4a86-94ae-8cc40ab53443");
});

test("capture failure alerts are urgent, theatre-filtered, and use exact titles", () => {
  const source = fs.readFileSync(new URL("../src/notifications.js", import.meta.url), "utf8");
  assert.match(source, /event_type === "capture_alert"/);
  assert.match(source, /preferences\.venues\.includes\(venueCode\)/);
  assert.match(source, /capture failed - CHECK NOW/);
  assert.match(source, /final capture failed/);
  assert.match(source, /"capture_alert",[\s\S]*\.has\(delivery\.notification_type\)/);
  assert.match(source, /urgency: urgent \? "high" : "normal"/);
  assert.match(source, /finalCaptureAlertIsProtected/);
  assert.match(source, /SELECT id FROM snapshots WHERE show_id=\?/);
  assert.match(source, /if \(await finalCaptureAlertIsProtected\(db, event\)\) continue/);
});

test("a late protected capture suppresses a queued final-failure notification", async () => {
  const finalEvent = {
    id: 91,
    event_key: "capture-alert:74121:final",
    event_type: "capture_alert",
    show_date: "2026-10-20",
    venue_code: "RTDM",
    payload_json: JSON.stringify({
      showId: "74121",
      venueCode: "RTDM",
      showTime: "09:30 PM",
      movieTitle: "Jailer 2",
      alertPhase: "final"
    })
  };
  const batches = [];
  const db = {
    prepare(sql) {
      const rows = async () => {
        if (sql.includes("FROM notification_events")) return { results: [finalEvent] };
        if (sql.includes("FROM push_subscriptions")) return { results: [{
          id: 4,
          venue_codes_json: '["RTDM"]',
          notification_types_json: '["capture_alert"]'
        }] };
        return { results: [] };
      };
      return {
        all: rows,
        bind(...values) {
          return {
            sql,
            values,
            all: rows,
            async first() {
              if (sql.includes("FROM snapshots")) return { id: 1888 };
              return null;
            }
          };
        }
      };
    },
    async batch(statements) {
      batches.push(statements);
      return statements.map(() => ({ success: true }));
    }
  };
  const env = {
    NOTIFICATIONS_ENABLED: "true",
    VAPID_SUBJECT: "mailto:test@example.com",
    VAPID_PUBLIC_KEY: "public-key",
    VAPID_PRIVATE_KEY: "private-key"
  };

  const result = await processNotificationEvents(db, env, new Date("2026-10-20T16:21:10.000Z"));

  assert.deepEqual(result, { processed: 1, queued: 0, available: true });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 1);
  assert.match(batches[0][0].sql, /UPDATE notification_events SET status='processed'/);
});

test("daily completeness alerts bypass entertainment filters while collector health stays silent", () => {
  const source = fs.readFileSync(new URL("../src/notifications.js", import.meta.url), "utf8");
  const start = source.indexOf("function operationalAlertDeliveryStatements");
  const end = source.indexOf("export async function processNotificationEvents", start);
  const operational = source.slice(start, end);
  assert.match(operational, /Daily capture check/);
  assert.doesNotMatch(operational, /Collector offline/);
  assert.doesNotMatch(operational, /Collector is back online/);
  assert.doesNotMatch(operational, /subscriptionPreferences/);
  assert.doesNotMatch(source, /new Set\(\["collector_offline"/);
});

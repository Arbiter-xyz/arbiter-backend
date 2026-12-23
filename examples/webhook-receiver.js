#!/usr/bin/env node
// Reference webhook receiver for Arbiter deliveries.
//
// Verifies the X-Arbiter-Signature header (see src/webhookDelivery.js):
//   v1 = hex(HMAC-SHA256(secret, "<t>.<raw body>"))
// and dedupes on X-Arbiter-Event-Id.
//
// Run locally (no install step, Node 22+):
//   ARBITER_WEBHOOK_SECRET=your-secret PORT=4000 node examples/webhook-receiver.js
//
// To point a local Arbiter instance at this receiver, start it with
//   WEBHOOK_ALLOW_INSECURE_TARGETS=true
// so http://localhost targets are permitted.
//
// Note: returning 410 Gone deactivates the webhook (see deactivateWebhook in
// src/webhookDelivery.js). Always answer 2xx quickly for accepted deliveries.

import http from "node:http";
import crypto from "node:crypto";

const SECRET = process.env.ARBITER_WEBHOOK_SECRET;
const PORT = Number(process.env.PORT || 4000);
const TOLERANCE_SECONDS = 300;

if (!SECRET) {
  console.error("ARBITER_WEBHOOK_SECRET is required");
  process.exit(1);
}

const seenEventIds = new Set();

function verifySignature(header, rawBody) {
  if (typeof header !== "string") return false;
  const parts = Object.fromEntries(
    header.split(",").map((kv) => {
      const idx = kv.indexOf("=");
      return [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isFinite(t) || !v1) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - t) > TOLERANCE_SECONDS) {
    return false;
  }
  const expected = crypto
    .createHmac("sha256", SECRET)
    .update(`${t}.${rawBody}`)
    .digest("hex");
  const a = Buffer.from(v1, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const server = http.createServer((req, res) => {
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }

  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    // Collect the raw body BEFORE parsing so the HMAC matches byte-for-byte.
    const rawBody = Buffer.concat(chunks).toString("utf8");

    if (!verifySignature(req.headers["x-arbiter-signature"], rawBody)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid signature" }));
      return;
    }

    const eventId = req.headers["x-arbiter-event-id"];
    if (eventId && seenEventIds.has(eventId)) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, duplicate: true }));
      return;
    }
    if (eventId) seenEventIds.add(eventId);

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid json" }));
      return;
    }

    const data = payload?.data ?? {};
    console.log(
      `event=${eventId ?? "-"} jobId=${data.jobId} status=${data.status} outcome=${data.outcome}`,
    );

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
});

server.listen(PORT, () => {
  console.log(`webhook receiver listening on http://localhost:${PORT}`);
});

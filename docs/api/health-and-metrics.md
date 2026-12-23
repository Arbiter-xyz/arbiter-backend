# Health, Stats, and Metrics API

Operational endpoints for liveness checks, deployment verification, and monitoring.

- [`GET /health`](#get-health) — liveness + deployment fingerprint
- [`GET /stats`](#get-stats) — real settlement statistics
- [`GET /metrics`](#get-metrics) — Prometheus metrics (bearer-token protected)

---

## `GET /health`

Liveness probe and deployment fingerprint. Used by `scripts/canary-preflight.js` to
verify that a canary deployment is serving the expected build.

**Important:** `/health` returns `ok: true` even when Redis is unreachable. The
store ping is best-effort; a failed ping is reported in the fingerprint
(`store` / `redis` fields) rather than by failing the endpoint. Do not treat
`ok: true` as proof that the backing store is healthy.

### Response fields

| Field | Type | Stable contract | Description |
| --- | --- | --- | --- |
| `ok` | boolean | yes | Always `true` when the process is serving. Does **not** reflect Redis reachability. |
| `onlineWorkers` | number | no | Count of currently connected workers. |
| `contractId` | string | no | Configured Stellar contract ID. |
| `deployment` | object | **yes** | Deployment fingerprint from `deploymentFingerprint()` in `src/canary.js`. Consumed by `scripts/canary-preflight.js` (`body.deployment`). |

### `deployment` fingerprint fields

Every field produced by `deploymentFingerprint()` in `src/canary.js`:

| Field | Type | Stable contract | Description |
| --- | --- | --- | --- |
| `instanceId` | string | yes | Unique ID for this process instance (`INSTANCE_ID`). |
| `version` | string | yes | Backend version / build identifier. |
| `commit` | string | yes | Git commit SHA of the running build. |
| `startedAt` | string | yes | ISO-8601 timestamp when the process started. |
| `store` | string | yes | Store backend in use (e.g. `redis` or in-memory). |
| `redis` | boolean | yes | Whether the best-effort Redis ping succeeded. `false` here is how an unreachable Redis is surfaced. |

> The `deployment` object and its fields above are a **stable contract** for
tooling. `scripts/canary-preflight.js` reads `body.deployment`; changing its
shape can silently break canary preflight. Add fields freely, but do not rename
or remove existing ones without updating the preflight script.

---

## `GET /stats`

Aggregate settlement statistics. Counts **real settlements only** — sandbox
activity is excluded.

| Field | Type | Description |
| --- | --- | --- |
| `settlements` | number | Total real settlements processed. |
| `volume` | string | Total settled volume (stroops / USDC as returned by `getStats`). |

See `src/stats.js` (`getStats`) for the authoritative shape.

---

## `GET /metrics`

Prometheus-format metrics for scraping.

### Authentication

When `METRICS_TOKEN` is configured, `/metrics` requires a bearer token:

```
Authorization: Bearer <METRICS_TOKEN>
```

Requests without a matching token receive **`401 Unauthorized`**. When
`METRICS_TOKEN` is unset, the endpoint is served without authentication (local
dev only).

### Series

The full list of exposed series is defined in `src/metrics.js` (see
`metricsHandler` and the metric registrations in that module).

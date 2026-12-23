# Alert Webhook Events

Besides Prometheus alert rules (see [`observability.md`](./observability.md)), the backend pages operators directly through `ALERT_WEBHOOK_URL`. Every event is emitted by `raiseAlert()` in `src/alerting.js`.

To verify the list of keys, run:

```bash
grep -rn "raiseAlert('" src
```

If a new key appears there without a section below, add one.

## Payload shape

Each webhook POST is JSON:

```json
{
  "text": "[arbiter-backend] treasury_low_balance: Platform USDC balance 42.10 below minimum 100",
  "key": "treasury_low_balance",
  "summary": "Platform USDC balance 42.10 below minimum 100",
  "details": { "balance": 42.1, "minimum": 100 },
  "source": "arbiter-backend",
  "ts": "2025-01-15T12:34:56.789Z"
}
```

- `text` is Slack-compatible and can be posted directly to an incoming webhook.
- `key` identifies the event type (one of the sections below).
- `summary` is a short human-readable description.
- `details` carries structured context; when a cooldown swallowed repeats it includes `suppressedAlerts`.
- `source` is always `arbiter-backend`.
- `ts` is the ISO-8601 emission time.

## Cooldown and `suppressedAlerts`

Alerts are throttled per `key` using `ALERT_COOLDOWN_MS` (see `.env.example`). The cooldown state is shared through the store, so multiple backend instances do not each fire the same alert. When repeats are suppressed during the cooldown window, the next emitted alert includes `details.suppressedAlerts` with the number of suppressed occurrences since the last delivery. Use it to judge whether the condition is persistent or a one-off.

## `treasury_low_balance`

- **Trigger:** edge-triggered when the platform/fiat-pool USDC balance crosses below `ALERT_TREASURY_MIN_USDC` (`src/alerting.js`).
- **Impact:** payers may be unable to complete USDC-funded flows; workers may see failed or delayed payouts.
- **What to do:** top up the platform/fiat-pool USDC, then confirm with `GET /admin/treasury`.

Example:

```json
{
  "text": "[arbiter-backend] treasury_low_balance: Platform USDC balance 42.10 below minimum 100",
  "key": "treasury_low_balance",
  "summary": "Platform USDC balance 42.10 below minimum 100",
  "details": { "balance": 42.1, "minimum": 100 },
  "source": "arbiter-backend",
  "ts": "2025-01-15T12:34:56.789Z"
}
```

## `treasury_low_xlm`

- **Trigger:** edge-triggered when the platform XLM balance crosses below `ALERT_TREASURY_MIN_XLM` (`src/alerting.js`).
- **Impact:** transaction fees and XLM-denominated operations may fail, blocking fulfillment and refunds.
- **What to do:** top up the platform XLM balance, then confirm with `GET /admin/treasury`.

Example:

```json
{
  "text": "[arbiter-backend] treasury_low_xlm: Platform XLM balance 12.00 below minimum 50",
  "key": "treasury_low_xlm",
  "summary": "Platform XLM balance 12.00 below minimum 50",
  "details": { "balance": 12, "minimum": 50 },
  "source": "arbiter-backend",
  "ts": "2025-01-15T12:34:56.789Z"
}
```

## `fulfillment_crashed`

- **Trigger:** the fulfillment job crashed unexpectedly (`src/oracle.js`). The job is marked `refund_pending_timeout` and relies on the contract's `refund_timeout()`.
- **Impact:** the payer's question is not fulfilled; the worker does not receive payment. The payer can recover funds once `refund_timeout()` elapses after `TIMEOUT_LEDGERS`.
- **What to do:** inspect the job/question, confirm it is Pending on-chain, and either let `refund_timeout()` elapse after `TIMEOUT_LEDGERS` or run `scripts/dr-sweep.js` (dry run first) to process pending refunds.

Example:

```json
{
  "text": "[arbiter-backend] fulfillment_crashed: Fulfillment job 123 crashed; marked refund_pending_timeout",
  "key": "fulfillment_crashed",
  "summary": "Fulfillment job 123 crashed; marked refund_pending_timeout",
  "details": { "jobId": 123, "questionId": "q_abc" },
  "source": "arbiter-backend",
  "ts": "2025-01-15T12:34:56.789Z"
}
```

## `refund_pending_timeout`

- **Trigger:** `refund()` itself failed for a job in `refund_pending_timeout` (`src/oracle.js`).
- **Impact:** the payer's refund is delayed; the worker remains unpaid.
- **What to do:** find the question, confirm it is Pending on-chain, and run `scripts/dr-sweep.js` (dry run first) or let `refund_timeout()` elapse after `TIMEOUT_LEDGERS`.

Example:

```json
{
  "text": "[arbiter-backend] refund_pending_timeout: refund() failed for question q_abc",
  "key": "refund_pending_timeout",
  "summary": "refund() failed for question q_abc",
  "details": { "questionId": "q_abc", "error": "tx failed" },
  "source": "arbiter-backend",
  "ts": "2025-01-15T12:34:56.789Z"
}
```

## Minimal Slack incoming-webhook example

The `text` field is already Slack-compatible. Point `ALERT_WEBHOOK_URL` at a Slack incoming webhook and the payload will render as a message. If you need to forward from an incident tool, post the raw JSON body; the `key`, `summary`, and `details` fields are available for routing and enrichment.

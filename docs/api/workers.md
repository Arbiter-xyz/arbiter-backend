# Public worker reads

Reference for the unauthenticated worker endpoints and the two public
leaderboards. All routes below are `GET`, require no auth, and return JSON.

Base URL: whatever host your deployment runs on (default local
`http://localhost:3000`).

## Units and trust model

- **`*Stroops` fields** (e.g. `owedStroops`, `stakeStroops`) are integer
  strings in stroops (1 USDC = 10,000,000 stroops). They are the raw
  on-chain amounts and are safe to compare against chain state.
- **Formatted USDC strings** (e.g. `owed`, `stake`) are human-readable
  decimal strings derived from the stroops value. Use them for display
  only; use the stroops field for arithmetic.
- **On-chain-verifiable**: `stake` / `stakeStroops` are read live from the
  Soroban contract on every request. `owed` / `owedStroops` reflect the
  contract's recorded balance.
- **Backend-asserted**: `reputation`, `matchRatio`, `analytics`, and
  `gamification` are recorded/derived by this backend from its own
  question history. They are not independently verifiable on-chain.

### Freshness and errors

- `stake` is read live from chain on each request (no cache).
- `reputation` and `analytics` are served from backend-recorded data.
- If the chain read for `stake` fails, the route responds with
  `500 Internal Server Error` and a JSON `{ "error": "..." }` body.

---

## `GET /workers/:address/owed`

Amount currently owed to the worker.

```json
{
  "address": "GABC...XYZ",
  "owedStroops": "12500000",
  "owed": "1.25"
}
```

---

## `GET /workers/:address/stake`

Worker's stake, read live from the contract. Returns `500` if the chain
read fails.

```json
{
  "address": "GABC...XYZ",
  "stakeStroops": "500000000",
  "stake": "50.00"
}
```

---

## `GET /workers/:address/reputation`

Backend-recorded reputation. `matchRatio` is `null` for a worker with no
recorded matches yet.

```json
{
  "address": "GABC...XYZ",
  "reputation": 42,
  "matchRatio": 0.93,
  "matches": 15
}
```

New worker:

```json
{
  "address": "GNEW...ABC",
  "reputation": 0,
  "matchRatio": null,
  "matches": 0
}
```

---

## `GET /workers/:address/analytics`

Backend-recorded analytics over a rolling window.

Query parameters:

- `days` — number of days to aggregate over (optional; defaults to the
  server's configured window).

```json
{
  "address": "GABC...XYZ",
  "days": 30,
  "questionsAnswered": 120,
  "questionsWon": 96,
  "matchRatio": 0.8
}
```

---

## `GET /workers/:address/gamification`

Worker's gamification state. The `newlyEarned` field is stripped from the
response (it is only meaningful at award time).

```json
{
  "address": "GABC...XYZ",
  "xp": 340,
  "level": 3,
  "badges": ["first-answer", "streak-7"]
}
```

---

## `GET /leaderboard`

Top workers by reputation/score. The leaderboard is designed as a
**portable asset** — its response shape is stable so third parties can
mirror or embed it.

Query parameters:

- `limit` — number of entries to return (optional; default `50`, capped
  at `200`).

```json
{
  "limit": 50,
  "entries": [
    { "address": "GABC...XYZ", "reputation": 42, "matchRatio": 0.93 },
    { "address": "GDEF...UVW", "reputation": 38, "matchRatio": 0.88 }
  ]
}
```

---

## `GET /leaderboard/xp`

Top workers by XP.

```json
{
  "entries": [
    { "address": "GABC...XYZ", "xp": 340, "level": 3 },
    { "address": "GDEF...UVW", "xp": 290, "level": 2 }
  ]
}
```

---

## `GET /gamification/badges`

Catalog of all badges that can be awarded.

```json
{
  "badges": [
    { "id": "first-answer", "name": "First Answer", "description": "Answered your first question" },
    { "id": "streak-7", "name": "7-Day Streak", "description": "Answered questions 7 days in a row" }
  ]
}
```

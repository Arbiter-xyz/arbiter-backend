# Collusion Review Runbook

Collusion flags are **leads for review, not verdicts**. The heuristics in
`src/collusion.js` surface suspicious worker pairs to operators; the only
admin write is clearing a pair. Nothing in the system slashes stake.

This runbook covers how to read a pair report, decide what to do, and keep
the review queue from going stale.

## How the scoring works

Each pair of workers is scored across five signals, each normalized to 0..1:

| Signal | Meaning | Typical false-positive pattern |
| --- | --- | --- |
| `sameWrong` | Both gave the identical (normalized) answer and it lost. Strongest signal. | Two workers who both picked the same plausible-but-wrong distractor on a hard question. |
| `lift` | How much more often the pair agrees than their individual match ratios predict. Only scored after `config.collusion.minSharedQuestions` shared quorums. | Small sample sizes; a pair that happened to share a few easy quorums. |
| `sync` | How often their answers land within `syncWindowMs` of each other. Weak on its own. | Easy questions get fast answers from everyone; shared office/CI infrastructure. |
| `referral` | One referred the other. Very weak on its own. | Referring people you actually know is the point of referrals. |
| `sharedIp` | Both connected to `/app/events` from the same IP (stored only as an HMAC). | Shared office NAT, VPN exit node, cloud/CI egress IP, mobile carrier NAT. |

Signals are combined with a weighted noisy-OR:

```
score = 1 - Π(1 - w_i * s_i)
```

with weights `sameWrong: 0.7`, `lift: 0.5`, `sharedIp: 0.4`, `sync: 0.35`,
`referral: 0.2`. No single weak signal can flag a pair on its own; each extra
signal raises the score without exceeding 1.

### What the thresholds do

- **flag threshold** — the pair is surfaced to operators and its shared
  quorums lose the reconcile fast path.
- **suspend threshold** — a high enough score drops both workers from
  routing (a soft gate that fails open like every other one).

A flag is not a suspension, and a suspension is not a verdict. Both are
reversible by clearing the pair.

## Admin routes

All three routes are admin-authenticated.

### List flagged pairs

```
GET /admin/collusion
```

Returns the flagged-pair index with each pair's current score and signal
breakdown. Use this as the review queue.

### Inspect one worker

```
GET /admin/collusion/workers/:workerId
```

Returns the worker's flagged partners, suspension state, and per-pair
signals. Use this to see whether a worker is suspended because of one pair
or several.

### Clear a pair

```
POST /admin/collusion/clear
{ "workers": ["workerA", "workerB"], "note": "shared office NAT; verified with ops" }
```

Clearing lifts the suspension, records the pair's `reviewedScore`, and only
a **worse** score re-suspends the pair. The `note` is optional but strongly
recommended — it is the audit trail for why the pair was cleared.

## Decision checklist

For each flagged pair, read the signal breakdown and ask:

1. **Is there a plausible innocent explanation?** Shared IP, referral,
   easy-question `sync`, small-sample `lift`.
2. **Is `sameWrong` present?** Identical wrong answers are the hardest to
   explain innocently. Treat as the primary signal.
3. **How many signals agree?** One weak signal is noise; several moderate
   signals together are worth a closer look.
4. **Is either worker already suspended?** Check
   `GET /admin/collusion/workers/:workerId`.

### Outcomes

**Clear** — the signals have an innocent explanation and the pair should
return to normal routing.

> Example: `sharedIp` + `sync` only, both workers connect from the same
> office NAT, no `sameWrong`. Clear with note
> `"shared office NAT; no sameWrong; verified"`.

**Leave suspended** — the signals are strong enough that you want more
settled quorums before deciding. Do nothing; the pair stays flagged and
suspended. Re-check on the next review cycle.

> Example: `sameWrong` + `lift` on a small sample. Wait for more shared
> quorums before clearing or escalating.

**Escalate** — multiple strong signals (`sameWrong` + `lift` + `sync`)
with no innocent explanation. Escalate to the security owner; do not clear.

> Example: `sameWrong` + `lift` + `sharedIp` across many shared quorums.
> Escalate and preserve the pair report.

### Writing the `note`

Keep notes short and factual: what you saw, what you checked, and why you
decided. Good: `"shared office NAT; no sameWrong; verified with ops"`.
Bad: `"looks fine"`.

## Review cadence

Review the flagged-pair queue **weekly**. Suspended workers sit out of
routing until cleared, so a stale queue means real workers are idle.

To find long-suspended workers, list `GET /admin/collusion` and sort by the
pair's first-flagged time; anything suspended for more than a week without a
note deserves a decision.

## What the system never does

- It never slashes stake. Collusion detection only flags and (at high
  scores) suspends routing.
- It never stores raw IPs — only an HMAC.
- It never treats a flag as a verdict. Clearing is always available.

## What to tell an affected worker

If a worker asks why they were suspended: explain that automated
collusion heuristics flagged a pair they shared quorums with, that this is
a review lead rather than an accusation, and that an operator is reviewing
the pair. Do not share the other worker's identity or the raw signal
scores.

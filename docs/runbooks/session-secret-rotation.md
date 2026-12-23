# Session Secret Rotation Runbook

Status: **supported, requires coordinated rollout across all instances.**
Owner: backend/ops.

`SESSION_SECRET` signs every worker and payer session. Rotating it is supported via
`SESSION_SECRET_PREVIOUS` plus a grace window, but the operational steps have sharp edges:

- The default grace window is **0** (`SESSION_SECRET_ROTATION_GRACE_MS` / `SESSION_SECRET_GRACE_MS`),
  which logs out every worker immediately.
- Without `SESSION_SECRET_ROTATED_AT`, each instance anchors the grace window to its own process
  start, so instances disagree about when the window ends.
- Session TTL defaults to 12h (`WORKER_SESSION_TTL_MS`), so a grace window shorter than that logs
  out live sessions.
- `COLLUSION_IP_HASH_SECRET` must differ from `SESSION_SECRET`.

## When to rotate

- **Scheduled** (e.g. periodic hygiene): use the graceful path below so live sessions survive.
- **Suspected leak / emergency**: rotate immediately with a zero grace window and accept a forced
  re-auth of every worker (see Emergency section).

Blast radius: every worker/payer session is signed by this secret. A misconfigured rotation can log
out all workers at once; a leaked secret lets an attacker forge sessions until rotated.

## Scheduled rotation (graceful)

1. Generate a new secret (e.g. `openssl rand -hex 32`). Keep it distinct from
   `COLLUSION_IP_HASH_SECRET`.
2. On **every** instance, set:
   - `SESSION_SECRET=<new>`
   - `SESSION_SECRET_PREVIOUS=<old>`
   - `SESSION_SECRET_ROTATION_GRACE_MS=<ms>` (or `SESSION_SECRET_GRACE_MS`; the longer name wins)
     set to at least `WORKER_SESSION_TTL_MS` (default 12h = `43200000`)
   - `SESSION_SECRET_ROTATED_AT=<now in epoch ms>` — **must be identical on every instance** so
     all instances agree on when the grace window ends.
3. Roll all instances (deploy the new env everywhere). Do not leave any instance on the old config.

## Verification

- An old token (signed with the previous secret) still authenticates on **every** instance during
  the grace window.
- A new token (signed with the new secret) authenticates on every instance.
- Confirm `SESSION_SECRET_ROTATED_AT` is identical across instances.

## Cleanup after the grace window

Once the grace window has elapsed (at least `WORKER_SESSION_TTL_MS` after
`SESSION_SECRET_ROTATED_AT`):

1. Unset `SESSION_SECRET_PREVIOUS` and `SESSION_SECRET_ROTATED_AT` on every instance.
2. Redeploy all instances.

## Emergency rotation (leaked secret)

1. Generate a new secret and set `SESSION_SECRET=<new>` on every instance.
2. Set the grace window to `0` (do **not** set `SESSION_SECRET_PREVIOUS`, or set the grace to 0) so
   tokens signed with the leaked secret are rejected immediately.
3. Roll all instances. Every worker is forced to re-authenticate; this is expected.
4. Revoked-session semantics: with a zero grace window, any session signed by the old secret is
   treated as invalid and rejected on every instance.

## Related

- `src/config.js` — grace window and `SESSION_SECRET_ROTATED_AT` handling.
- `.env.example` — env var names and aliases.
- Issue #490 — anchoring the grace window; if defaults change, update this runbook in the same PR.

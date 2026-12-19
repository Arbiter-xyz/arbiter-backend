## What

<!-- What does this PR change and why? -->

## Why

<!-- Link context, motivation, or related discussion. -->

Closes #

## Checklist

- [ ] `npm run lint && npm test && npm run boot-smoke-test` pass locally
- [ ] New env vars added to `.env.example` (`npm run check:env`)
- [ ] Touches money/signing paths (billing, sponsor, stellarClient, oracle settle)? If yes, explain idempotency and failure behaviour
- [ ] Docs updated (`docs/api/*`, runbooks)
- [ ] Evidence the linked issue is fixed (test name or repro)

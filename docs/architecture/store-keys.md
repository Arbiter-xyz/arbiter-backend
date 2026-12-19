# Store Key Catalog

Every `*_PREFIX` / `*_KEY` constant declared under `src/` is listed here so ops work
(Redis memory sizing, GDPR erasure, disaster recovery, read-replica routing) has one
reference for what keys exist, who owns them, whether they expire, and whether they
hold personal data.

Regenerate the source list with:

```sh
grep -nE "_PREFIX\s*=|_KEY\s*=" src/*.js
```

Columns:

- **Key / pattern** — the literal prefix or key name, with `{...}` for interpolated parts.
- **Owner** — the module that declares and writes it.
- **Value shape** — what is stored under the key.
- **TTL** — expiry, or `none, durable` when the key must never silently expire.
- **PII?** — whether the value can contain personal data.
- **Cleared by** — how the key is removed (erasure, DR, explicit delete).
- **Survives failover?** — whether the key must survive a Redis failover (durable state).

## Durable identity / config

| Key / pattern | Owner | Value shape | TTL | PII? | Cleared by | Survives failover? |
| --- | --- | --- | --- | --- | --- | --- |
| `account:{accountId}` | `src/billing.js` | `{ createdAt, suspended }` | none, durable | no | GDPR erasure / explicit delete | yes |
| `apikey:{hash}` | `src/billing.js` | `{ accountId }` | none, durable | no (hashed key) | key rotation / erasure | yes |
| `account-key:{accountId}` | `src/billing.js` | hashed API key string | none, durable | no (hashed key) | key rotation / erasure | yes |
| `tax-profile:{accountId}` | `src/taxReport.js` | tax profile object | none, durable | **yes** | GDPR erasure | yes |
| `webhook:{id}` | `src/webhooks.js` | webhook registration | none, durable | no | explicit delete / erasure | yes |
| `webhook-delivery:{id}` | `src/webhooks.js` | delivery record | `config.jobResultTtlMs` | no | TTL expiry | no |
| `referral:{code}` | `src/referrals.js` | referral record | none, durable | no | explicit delete / erasure | yes |
| `referral-code:{accountId}` | `src/referrals.js` | referral code string | none, durable | no | erasure | yes |
| `auto-withdraw:{accountId}` | `src/autoWithdraw.js` | auto-withdraw config | none, durable | no | erasure | yes |
| `collusion:worker-ips:{workerId}` | `src/collusion.js` | IP list | none, durable | **yes** | GDPR erasure | yes |
| `collusion:flag:{id}` | `src/collusion.js` | collusion flag record | none, durable | no | explicit delete | yes |

## Money (credits, reservations, earnings)

| Key / pattern | Owner | Value shape | TTL | PII? | Cleared by | Survives failover? |
| --- | --- | --- | --- | --- | --- | --- |
| `credit:{accountId}` | `src/billing.js` | integer stroops | none, durable | no | erasure | yes |
| `pending-reservations` | `src/billing.js` | hash of `{accountId}:{questionId}` → reservation | none, durable | no | settle / reconcile sweep | yes |
| `earnings:{workerId}` | `src/earnings.js` | earnings total | none, durable | no | erasure | yes |
| `earnings-history:{workerId}` | `src/earnings.js` | bounded array of entries | none, durable | no | erasure | yes |
| `invoice-usage:{accountId}` | `src/billing.js` | running usage total | none, durable | no | erasure | yes |
| `invoice-billed:{accountId}` | `src/billing.js` | boolean flag | none, durable | no | erasure | yes |

## Ephemeral (presence, rate limits, challenges)

| Key / pattern | Owner | Value shape | TTL | PII? | Cleared by | Survives failover? |
| --- | --- | --- | --- | --- | --- | --- |
| `presence:{workerId}` | `src/presence.js` | heartbeat timestamp | short TTL | no | TTL expiry | no |
| `ratelimit:{scope}:{id}` | `src/rateLimit.js` | counter | short TTL | no | TTL expiry | no |
| `challenge:{id}` | `src/challenges.js` | challenge payload | short TTL | no | TTL expiry | no |
| `job-result:{jobId}` | `src/jobs.js` | job result | `config.jobResultTtlMs` | no | TTL expiry | no |
| `job:{jobId}` | `src/jobs.js` | job record | `config.jobResultTtlMs` | no | TTL expiry | no |

## Indexes (bounded arrays)

| Key / pattern | Owner | Value shape | TTL | PII? | Cleared by | Survives failover? |
| --- | --- | --- | --- | --- | --- | --- |
| `worker-index` | `src/jobs.js` | bounded array of worker ids | none, durable | no | explicit trim | yes |
| `payer-index` | `src/jobs.js` | bounded array of payer ids | none, durable | no | explicit trim | yes |
| `question-index` | `src/jobs.js` | bounded array of question ids | none, durable | no | explicit trim | yes |

## Failover notes

Keys marked **yes** in *Survives failover?* are durable state (identity, money,
indexes) and must be backed by a Redis deployment with persistence/replication so a
failover does not lose them. Ephemeral keys (presence, rate limits, challenges, job
results) may be lost on failover and will be recreated on demand.

## Related

- [Disaster recovery runbook](../runbooks/disaster-recovery.md)

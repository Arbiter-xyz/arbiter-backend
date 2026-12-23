-- #91: relational backing for store.js's KV interface (src/postgresStore.js).
--
-- Every table has the same three base columns, so PostgresStore can run the
-- whole store.js method surface (get/set/incr/decrIfAtLeast/hsetnx/...)
-- against any of them with one set of statements:
--
--   id          the store key with its family prefix stripped
--               ('job:42' -> store_jobs.id = '42'); unprefixed keys keep
--               the whole key in store_kv.id
--   value       the record, exactly what store.set() was given (jsonb)
--   expires_at  NULL = durable; otherwise the row is invisible once
--               expires_at <= now() and is deleted by the expiry sweep
--
-- Lookup columns are GENERATED from `value`, never written by the
-- application, so a store.set() of the same JSON a Redis deployment stores
-- keeps them correct with zero call-site changes. Each one is guarded with
-- jsonb_typeof() so an unexpected shape yields NULL instead of failing the
-- write.

CREATE TABLE store_kv (
  id         text PRIMARY KEY,
  value      jsonb NOT NULL,
  expires_at timestamptz
);

-- job:{questionId} — jobs.js. Backs admin.js::listTransactions() filters.
CREATE TABLE store_jobs (
  id            text PRIMARY KEY,
  value         jsonb NOT NULL,
  expires_at    timestamptz,
  payer         text GENERATED ALWAYS AS (value ->> 'payer') STORED,
  status        text GENERATED ALWAYS AS (value ->> 'status') STORED,
  outcome       text GENERATED ALWAYS AS (value ->> 'outcome') STORED,
  created_at_ms bigint GENERATED ALWAYS AS (
    CASE WHEN jsonb_typeof(value -> 'createdAt') = 'number'
      THEN (value ->> 'createdAt')::numeric::bigint END
  ) STORED
);
CREATE INDEX store_jobs_created_idx ON store_jobs (created_at_ms DESC, id DESC);
CREATE INDEX store_jobs_payer_idx ON store_jobs (payer, created_at_ms DESC);
CREATE INDEX store_jobs_outcome_idx ON store_jobs (outcome, created_at_ms DESC);
CREATE INDEX store_jobs_status_idx ON store_jobs (status, created_at_ms DESC);

-- rep:{workerId} — dispatch.js reputation ({ matched, total }).
CREATE TABLE store_reputation (
  id         text PRIMARY KEY,
  value      jsonb NOT NULL,
  expires_at timestamptz,
  matched    bigint GENERATED ALWAYS AS (
    CASE WHEN jsonb_typeof(value -> 'matched') = 'number' THEN (value ->> 'matched')::numeric::bigint END
  ) STORED,
  total      bigint GENERATED ALWAYS AS (
    CASE WHEN jsonb_typeof(value -> 'total') = 'number' THEN (value ->> 'total')::numeric::bigint END
  ) STORED
);
CREATE INDEX store_reputation_total_idx ON store_reputation (total DESC);

-- payer-questions:{payerAddress} — payerIndex.js (array of question ids).
CREATE TABLE store_payer_questions (
  id         text PRIMARY KEY,
  value      jsonb NOT NULL,
  expires_at timestamptz
);

-- pending:{questionId} — pendingQuestions.js (paid-for, not yet dispatched).
CREATE TABLE store_pending_questions (
  id         text PRIMARY KEY,
  value      jsonb NOT NULL,
  expires_at timestamptz
);

-- anchor-tx:{id} — anchorRecords.js.
CREATE TABLE store_anchor_transactions (
  id         text PRIMARY KEY,
  value      jsonb NOT NULL,
  expires_at timestamptz
);

-- credit:{accountId} — billing.js prepaid balance in stroops (a bare JSON
-- number). decrIfAtLeast() reserves against this row.
CREATE TABLE store_credit_balances (
  id         text PRIMARY KEY,
  value      jsonb NOT NULL,
  expires_at timestamptz,
  balance    numeric GENERATED ALWAYS AS (
    CASE WHEN jsonb_typeof(value) = 'number' THEN (value #>> '{}')::numeric END
  ) STORED
);

-- apikey:{sha256(rawKey)} — billing.js / apiKeyAuth.js ({ accountId }).
CREATE TABLE store_api_keys (
  id         text PRIMARY KEY,
  value      jsonb NOT NULL,
  expires_at timestamptz,
  account_id text GENERATED ALWAYS AS (value ->> 'accountId') STORED
);
CREATE INDEX store_api_keys_account_idx ON store_api_keys (account_id);

-- account:{accountId} — billing.js.
CREATE TABLE store_accounts (
  id         text PRIMARY KEY,
  value      jsonb NOT NULL,
  expires_at timestamptz
);

-- Partial indexes for the expiry sweep (PostgresStore.purgeExpired()).
CREATE INDEX store_kv_expiry_idx ON store_kv (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX store_jobs_expiry_idx ON store_jobs (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX store_reputation_expiry_idx ON store_reputation (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX store_payer_questions_expiry_idx ON store_payer_questions (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX store_pending_questions_expiry_idx ON store_pending_questions (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX store_anchor_transactions_expiry_idx ON store_anchor_transactions (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX store_credit_balances_expiry_idx ON store_credit_balances (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX store_api_keys_expiry_idx ON store_api_keys (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX store_accounts_expiry_idx ON store_accounts (expires_at) WHERE expires_at IS NOT NULL;

# Gasless Relay (`/sponsor`)

The `/sponsor` routes carry the "payers and workers never need XLM" promise. The client builds and signs an **inner** Stellar transaction; the platform wraps it in a fee-bump transaction and pays the fee. All routes are served by `src/server.js` and backed by `src/sponsor.js`.

## Fee-bump model

1. The client builds the inner transaction (the contract call or operation described per route below) and signs it with the relevant account key(s).
2. The client sends the signed inner transaction XDR to the relay.
3. The relay validates the inner transaction against the route's security checks, wraps it in a fee-bump transaction signed by the sponsor account, and submits it to the network.
4. The relay returns the submitted transaction hash.

Because the relay pays the fee, it refuses any inner transaction that does not match what the route expects. Most failures are returned as **`400`** on purpose: a rejected fee-bump is almost always the security check refusing a malformed or mismatched inner transaction, not a server fault.

## Rate limits

- Every `/sponsor` route is subject to the per-IP `sponsor` rate-limit bucket.
- Onboarding additionally has a per-address throttle of **3 requests per 60 seconds** on top of the IP bucket.

## Routes at a glance

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/sponsor/onboard/build` | Build the sponsored onboarding transaction for a new address |
| `POST` | `/sponsor/onboard/submit` | Submit the signed onboarding transaction |
| `POST` | `/sponsor/pay` | Sponsor a payer's payment for a question |
| `POST` | `/sponsor/stake` | Sponsor a worker's stake |
| `POST` | `/sponsor/withdraw` | Sponsor a worker's withdrawal |
| `POST` | `/sponsor/withdraw-balance` | Sponsor a payer's balance withdrawal |

---

## `POST /sponsor/onboard/build`

Builds the unsigned onboarding transaction (sponsored account creation + USDC trustline) for a new address.

**Body**

```json
{ "address": "GNEW..." }
```

**Response `200`**

```json
{ "xdr": "AAAAAgAAAAB..." }
```

Sign the returned `xdr` with the new address's key and submit it to `POST /sponsor/onboard/submit`.

**Errors**

- `400` — `address` is not a valid Stellar address or the body is malformed.
- `429` — rate limited (IP `sponsor` bucket or the per-address onboarding throttle).

---

## `POST /sponsor/onboard/submit`

Submits the signed onboarding transaction. The inner transaction must be the sponsored account creation + USDC trustline for the address, signed by that address.

**Body**

```json
{ "xdr": "<signed xdr>" }
```

**Response `200`**

```json
{ "hash": "<transaction hash>" }
```

**Errors**

- `400` — malformed XDR, or the inner transaction does not match the expected onboarding operation/signature.
- `429` — rate limited (IP `sponsor` bucket or the per-address onboarding throttle).

---

## `POST /sponsor/pay`

Sponsors a payer's payment for a question. The inner transaction must contain the payment for `questionId` from `payerAddress`, signed by the payer.

**Body**

```json
{
  "xdr": "<signed xdr>",
  "payerAddress": "GPAYER...",
  "questionId": "<question id>"
}
```

**Response `200`**

```json
{ "hash": "<transaction hash>" }
```

**Errors**

- `400` — malformed XDR, or the inner transaction does not match the expected payment for `payerAddress`/`questionId`.
- `429` — rate limited (IP `sponsor` bucket).

---

## `POST /sponsor/stake`

Sponsors a worker's stake. The inner transaction must contain the stake of `amountStroops` from `workerAddress`, signed by the worker.

**Body**

```json
{
  "xdr": "<signed xdr>",
  "workerAddress": "GWORKER...",
  "amountStroops": "10000000"
}
```

**Response `200`**

```json
{ "hash": "<transaction hash>" }
```

**Errors**

- `400` — malformed XDR, or the inner transaction does not match the expected stake for `workerAddress`/`amountStroops`.
- `429` — rate limited (IP `sponsor` bucket).

---

## `POST /sponsor/withdraw`

Sponsors a worker's withdrawal. The inner transaction must contain the withdrawal of `amountStroops` for `workerAddress`, signed by the worker.

**Body**

```json
{
  "xdr": "<signed xdr>",
  "workerAddress": "GWORKER...",
  "amountStroops": "10000000",
  "beneficiaryAddress": "GBENEFICIARY..."
}
```

`beneficiaryAddress` is optional. When omitted, the withdrawal goes to `workerAddress` (`withdraw`). When supplied, the withdrawal is directed to that beneficiary (`withdraw_to`).

**Response `200`**

```json
{ "hash": "<transaction hash>" }
```

**Errors**

- `400` — malformed XDR, or the inner transaction does not match the expected withdrawal for `workerAddress`/`amountStroops`/`beneficiaryAddress`.
- `429` — rate limited (IP `sponsor` bucket).

---

## `POST /sponsor/withdraw-balance`

Sponsors a payer's balance withdrawal. The inner transaction must contain the balance withdrawal of `amountStroops` for `payerAddress`, signed by the payer.

**Body**

```json
{
  "xdr": "<signed xdr>",
  "payerAddress": "GPAYER...",
  "amountStroops": "10000000"
}
```

**Response `200`**

```json
{ "hash": "<transaction hash>" }
```

**Errors**

- `400` — malformed XDR, or the inner transaction does not match the expected balance withdrawal for `payerAddress`/`amountStroops`.
- `429` — rate limited (IP `sponsor` bucket).

---

## What the relay refuses

The relay validates every inner transaction before fee-bumping and returns `400` when it does not match the route's expectations. In general it refuses:

- XDR that cannot be decoded, or that is not a single inner transaction.
- Inner transactions whose operations do not match the route's expected contract call/operation.
- Inner transactions whose source account, addresses, or amounts do not match the request body.
- Inner transactions missing the required signature(s) from the relevant account.

These checks are intentionally strict; a mismatch is a client bug, not a transient failure.

---

## Sequence example

1. **Onboard** — `POST /sponsor/onboard/build { address }`, sign the returned `xdr` with the new address, then `POST /sponsor/onboard/submit { xdr }`.
2. **Stake** — build and sign the stake inner transaction, then `POST /sponsor/stake { xdr, workerAddress, amountStroops }`.
3. **Answer questions** — normal question flow (no XLM required).
4. **Withdraw** — build and sign the withdrawal inner transaction, then `POST /sponsor/withdraw { xdr, workerAddress, amountStroops, beneficiaryAddress? }`.

```bash
# 1. Onboard
curl -X POST https://api.example.com/sponsor/onboard/build \
  -H 'Content-Type: application/json' \
  -d '{"address":"GNEW..."}'

curl -X POST https://api.example.com/sponsor/onboard/submit \
  -H 'Content-Type: application/json' \
  -d '{"xdr":"<signed xdr>"}'

# 2. Stake
curl -X POST https://api.example.com/sponsor/stake \
  -H 'Content-Type: application/json' \
  -d '{"xdr":"<signed xdr>","workerAddress":"GWORKER...","amountStroops":"10000000"}'

# 4. Withdraw
curl -X POST https://api.example.com/sponsor/withdraw \
  -H 'Content-Type: application/json' \
  -d '{"xdr":"<signed xdr>","workerAddress":"GWORKER...","amountStroops":"10000000"}'
```

Where `sdk/typescript` already wraps these routes, prefer the SDK helpers over raw HTTP calls.

---

## Related

- [Referrals and Automated Onboarding](./referrals.md) — the `/workers/:address/onboard` flow that produces the onboarding transaction.
- Open issues track current behaviour for `/sponsor/onboard/submit` and fee-bump fees.

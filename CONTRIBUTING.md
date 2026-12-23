# Contributing to Arbiter Backend

Thanks for your interest in contributing! This guide covers local setup, the test suites, and what CI expects from your pull request.

## Prerequisites

- **Node.js 22** — the exact version is pinned in `.nvmrc`. If you use `nvm`, run `nvm use` in the repo root.
- **npm** (bundled with Node 22).
- **Redis (optional)** — only needed for the Redis concurrency test suite. A local `redis:7` container is sufficient (see [Redis tests](#redis-tests)).
- **Python 3.11+** — only needed if you work on the Python SDK.

## Quick start

```bash
git clone https://github.com/Arbiter-xyz/arbiter-backend.git
cd arbiter-backend
nvm use                 # Node 22 from .nvmrc
npm install
cp .env.example .env    # fill in any values you need
npm start               # run the server
npm run dev             # run with watch/reload for development
```

For the three-repo full-stack setup (backend + frontend + contracts), see [`docs/local-full-stack.md`](docs/local-full-stack.md).

## Test matrix

Every npm script and the CI job that gates it:

| Command | What it does | CI job / workflow |
| --- | --- | --- |
| `npm start` | Start the server | — (local only) |
| `npm run dev` | Start with watch/reload | — (local only) |
| `npm run check` | Type/lint/static checks | `test` job (`.github/workflows/ci.yml`) |
| `npm test` | Unit/integration test suite | `test` job (`.github/workflows/ci.yml`) |
| `npm run test:redis` | Redis concurrency suite (requires Redis) | `redis-concurrency` job (`.github/workflows/ci.yml`) |
| `npm run lint` | ESLint | `test` job (`.github/workflows/ci.yml`) |
| `npm run verify-provenance` | Verify dependency provenance | `test` job (`.github/workflows/ci.yml`) |
| `npm run boot-smoke-test` | Boot the server and smoke-test startup | `test` job (`.github/workflows/ci.yml`) |
| `npm run canary:preflight` | Canary preflight checks | `test` job (`.github/workflows/ci.yml`) |
| `npm run check:env` | Check `.env.example` drift against env usage | `env-example` drift check (`.github/workflows/ci.yml`) |
| `npm run check:routes` | Verify HTTP route documentation coverage | `test` job (`.github/workflows/ci.yml`) |

CI also runs `npm audit` in the `test` job, and a separate `mcp-server` job runs the MCP server tests. The SDK has its own workflow (`.github/workflows/sdk.yml`) covering TypeScript typecheck/test/build and Python `pytest`.

### Redis tests

The Redis concurrency suite needs a reachable Redis instance. Run one locally with Docker:

```bash
docker run -d -p 6379:6379 redis:7
REDIS_URL=redis://127.0.0.1:6379 npm run test:redis
```

### MCP server tests

```bash
cd mcp-server
npm ci
npm test
```

### SDK tests

TypeScript SDK:

```bash
cd sdk/typescript
npm ci
npm run typecheck
npm test
npm run build
```

Python SDK:

```bash
cd sdk/python
pip install -e '.[dev]'
pytest
```

## Code style

- **ESLint** is the source of truth — run `npm run lint` before pushing.
- **ESM only.** The package uses `"type": "module"`. Do not use `require()` or CommonJS syntax; several dead modules in the past came from stray `require()` calls. Use `import`/`export` everywhere.
- Keep changes focused and avoid unrelated reformatting.

## Commit and PR expectations

- **CI must be green** before a PR is merged. Check the `test`, `env-example`, `mcp-server`, `redis-concurrency` jobs and the SDK workflow as applicable.
- **Describe what changed and why** in the PR description. Link any related issue.
- **Keep PRs focused** — one logical change per PR makes review and rollback easier.
- If you add or change environment variables, update `.env.example` so `npm run check:env` passes.
- If you add or change HTTP routes, update the corresponding docs so `npm run check:routes` passes.

## Where docs go

- **`docs/api/`** — HTTP route documentation.
- **`docs/runbooks/`** — operational runbooks.
- **`docs/local-full-stack.md`** — the three-repo local setup.

## Security

Please do **not** open public issues for security vulnerabilities. Report them privately as described in [`SECURITY.md`](SECURITY.md).
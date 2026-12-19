# Minimal LLM Gateway

A small, production-minded HTTP proxy sitting between callers and upstream LLM providers (Groq, Gemini, OpenAI, or an opt-in local mock), built with **Node.js 20, plain JavaScript (ESM), Express, and SQLite (`better-sqlite3`)**.

It handles:
- **Virtual API keys** (`gw_...`) — stored only as SHA-256 hashes; real provider keys stay server-side; raw keys are never accepted in URL query parameters.
- **Atomic per-key budgets + crash recovery** — integer USD micro-dollars (with INR display) enforced via two-phase Reserve → Settle in SQLite (`BEGIN IMMEDIATE`), backed by a `reservations` table and a TTL sweep that recovers stale reservations after a crash.
- **Usage & spend logging** — synchronous per-request SQLite persistence answering *"how much has key X spent?"*.
- **Retry & fallback resilience** — configurable provider chain (`PROVIDER_ORDER`), per-provider timeouts, retry-once on transient `5xx`/timeouts, immediate fallback on `429`/`401`/`403`, and fail-fast on caller `400`/`422`.
- **Non-streaming OpenAI-compatible subset** — `POST /v1/chat/completions` (explicitly rejects `stream: true` with `400`).
- **Rule-based cheap-vs-capable router (stretch)** — when a request sends `"model": "auto"`, [router.js](./src/router.js) deterministically picks a cheap or capable model before budget reservation and logs counterfactual cost savings.

See [DECISIONS.md](./DECISIONS.md) for architecture tradeoffs and [AI-LOG.md](./AI-LOG.md) for how AI was used to build this.

## Quick Start (Local)

```bash
npm install
cp .env.example .env
# Edit .env and set ADMIN_API_KEY + at least one of GROQ_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY
# (Or set PROVIDER_ORDER=mock to test locally with zero external API keys.)
npm start
```

Run the automated integration test suite (uses local mock HTTP upstream servers — no real API keys required):

```bash
npm test
```

## Key Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` (Docker/Fly: `8080`) | HTTP listen port |
| `ADMIN_API_KEY` | *(required for `/admin/*`)* | Secret for admin endpoints (`X-Admin-Key`) |
| `DB_PATH` | `./data/gateway.db` | SQLite database file path (parent directory auto-created) |
| `RESERVATION_TTL_SECONDS` | `120` | Seconds before an un-settled in-flight reservation is swept and released (must exceed max provider timeout × retries) |
| `PROVIDER_ORDER` | `groq,gemini` | Comma-separated fallback chain (`groq`, `gemini`, `openai`, `mock`) |
| `PROVIDER_TIMEOUT_MS` | `15000` | Per-provider request timeout |
| `PROVIDER_MAX_RETRIES` | `1` | Retries per provider on transient `5xx`/timeout/network errors |
| `GROQ_API_KEY` / `GEMINI_API_KEY` / `OPENAI_API_KEY` | *(empty)* | Real provider credentials (server-side only) |
| `ENABLE_MOCK_FALLBACK` | `false` | Opt-in mock fallback (keep `false` in production) |
| `USD_TO_INR` | `84` | Display conversion rate for INR values in usage responses |
| `ROUTER_CHEAP_MODEL` | `openai/gpt-oss-20b` | Model used by `"model": "auto"` for short simple prompts |
| `ROUTER_CAPABLE_MODEL` | `openai/gpt-oss-120b` | Model used by `"model": "auto"` for complex/long prompts |
| `ROUTER_LONG_PROMPT_CHARS` | `1500` | Total prompt character threshold to escalate to capable model |
| `ROUTER_MAX_TOKENS_CHEAP` | `300` | `max_tokens` threshold to escalate to capable model |

See [.env.example](./.env.example) for all options.

## API Reference

| Method & Path | Auth | Purpose |
| --- | --- | --- |
| `GET /` | None | Service info and endpoint summary JSON |
| `GET /health` | None | Health check, DB ping, active provider names |
| `POST /admin/keys` | `X-Admin-Key` | Issue a new virtual key (`name`, `budget_usd`) |
| `GET /admin/keys` | `X-Admin-Key` | List all keys with budget/spent/reserved/remaining (never returns raw key or hash) |
| `PATCH /admin/keys/:id` | `X-Admin-Key` | Update `name`, `budget_usd`, or `active` (`true`/`false`) |
| `DELETE /admin/keys/:id` | `X-Admin-Key` | Revoke & delete a key and its usage logs |
| `GET /admin/usage?key_id=<id>` | `X-Admin-Key` | Spend summary, per-model breakdown, and recent requests (`?key=` is rejected with `400` so raw keys never leak into URLs/access logs) |
| `GET /v1/usage` | `Bearer gw_...` | Caller self-service spend lookup |
| `POST /v1/chat/completions` | `Bearer gw_...` | Proxied non-streaming chat completion with budget enforcement & fallback |

## Example Requests (`curl`)

Replace `BASE_URL` with `http://localhost:3000` (or your deployed URL):

```bash
export BASE_URL="http://localhost:3000"
export ADMIN_API_KEY="your-admin-key"

# 1. Health check
curl -s "$BASE_URL/health" | jq

# 2. Create a virtual key with a $0.05 budget
curl -s -X POST "$BASE_URL/admin/keys" \
  -H "Content-Type: application/json" \
  -H "X-Admin-Key: $ADMIN_API_KEY" \
  -d '{"name":"intern-demo","budget_usd":0.05}' | jq

# Save BOTH "id" (non-secret) and "key" (shown only once!)
export KEY_ID="key_..."
export VIRTUAL_KEY="gw_..."

# 3. Proxy a chat completion
curl -i -X POST "$BASE_URL/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $VIRTUAL_KEY" \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Explain HTTP 402 in one sentence."}],
    "max_tokens": 100
  }'

# Response includes headers:
#   X-Gateway-Provider: groq
#   X-Gateway-Model: openai/gpt-oss-20b
#   X-Gateway-Fallback: false
#   X-Gateway-Cost-Usd: 0.000012
#   X-Gateway-Routed-Model: openai/gpt-oss-20b  (when model is "auto")
#   X-Gateway-Route-Reason: short simple prompt (when model is "auto")
#   X-Request-Id: req_...

# 3b. Auto-routed complex prompt (escalates to capable model)
curl -i -X POST "$BASE_URL/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $VIRTUAL_KEY" \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Analyze step by step why SQLite BEGIN IMMEDIATE prevents race conditions."}],
    "max_tokens": 250
  }'
# Response headers include X-Gateway-Routed-Model: openai/gpt-oss-120b and X-Gateway-Route-Reason: keyword: analyze

# 4. Check how much the key has spent (admin uses non-secret key_id, never raw key in URL)
curl -s "$BASE_URL/admin/usage?key_id=$KEY_ID" \
  -H "X-Admin-Key: $ADMIN_API_KEY" | jq

# Or caller self-service lookup (virtual key goes in Authorization header)
curl -s "$BASE_URL/v1/usage" \
  -H "Authorization: Bearer $VIRTUAL_KEY" | jq
```

## Deploy to Fly.io (Recommended — Persistent SQLite Volume)

SQLite requires a **single machine** with a **persistent volume** so virtual keys and usage logs survive redeploys. [fly.toml](./fly.toml) configures `DB_PATH=/data/gateway.db`, port `8080`, HTTP check `/health`, `auto_stop_machines = false`, and mounts the `gateway_data` volume at `/data`.

```bash
# 1. Initialize Fly app config (keep the existing fly.toml when prompted; do not deploy yet)
fly launch --no-deploy

# 2. Create the 1 GB persistent volume in the same region as primary_region in fly.toml
fly volumes create gateway_data --region sin --size 1

# 3. Set secrets (server-side only — never committed to git)
fly secrets set \
  ADMIN_API_KEY="$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")" \
  GROQ_API_KEY="your-groq-key" \
  GEMINI_API_KEY="your-gemini-key"

# 4. Deploy and ensure strictly 1 machine (SQLite is single-instance)
fly deploy
fly scale count 1

# 5. Create your first virtual key
curl -s -X POST "https://<your-app>.fly.dev/admin/keys" \
  -H "Content-Type: application/json" \
  -H "X-Admin-Key: $ADMIN_API_KEY" \
  -d '{"name":"first-prod-key","budget_usd":0.10}'

# 6. Run live smoke test & live concurrency verification
BASE_URL="https://<your-app>.fly.dev" ADMIN_API_KEY="$ADMIN_API_KEY" ./scripts/smoke-test.sh
BASE_URL="https://<your-app>.fly.dev" ADMIN_API_KEY="$ADMIN_API_KEY" node scripts/concurrency-live.js
```

> **Note on Render**: [render.yaml](./render.yaml) is still included, but Render's free tier uses an ephemeral disk so SQLite data resets on every redeploy. Use Fly.io with a volume for persistent storage without changing the datastore.

### Docker locally

```bash
docker build -t minimal-llm-gateway .
docker run --rm -p 8080:8080 \
  -v "$(pwd)/data:/data" \
  -e ADMIN_API_KEY=dev-admin-secret \
  -e PROVIDER_ORDER=mock \
  minimal-llm-gateway
```

## Project Layout

```text
src/
  config.js      Env loading, validation (DB_PATH, RESERVATION_TTL_SECONDS), provider registry
  pricing.js     Integer micro-dollar model pricing & pre-flight token estimator
  crypto.js      Virtual key generation, SHA-256 hashing, timing-safe compare
  logger.js      Structured JSON logger with automatic secret redaction
  db.js          SQLite (WAL) schema, reservations table, atomic Reserve/Settle & TTL sweep
  providers.js   OpenAI-compatible upstream client, timeout, retry & fallback engine
  router.js      Pure rule-based cheap-vs-capable router for model: "auto"
  app.js         Express app factory, auth middleware, admin & /v1 routes
  server.js      HTTP entrypoint, startup/interval reservation sweep & graceful shutdown
scripts/
  smoke-test.sh        Live 6-step curl smoke test against any deployed URL
  concurrency-live.js  Live 8-way concurrent request test against any deployed URL
test/
  gateway.test.js      Automated integration tests (budgets, concurrency, fallback, TTL sweep, redaction)
```

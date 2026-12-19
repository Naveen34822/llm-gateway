# Architectural Decisions (`DECISIONS.md`)

> Deployed URL: `https://minimal-llm-gateway.fly.dev`
> Example curl: see `README.md` (replace `BASE_URL` with `https://minimal-llm-gateway.fly.dev`)

## What I Built

I built a minimal HTTP LLM gateway in **Node.js 20, plain JavaScript (ESM), Express, and SQLite (`better-sqlite3`)** that proxies non-streaming `POST /v1/chat/completions` requests to OpenAI-compatible upstream providers (Groq primary, Gemini secondary, optional OpenAI, and an opt-in local mock). Callers authenticate with gateway-issued virtual keys (`gw_...`, stored only as SHA-256 hashes), while real provider credentials stay strictly in server environment variables. Every key carries a hard USD budget (stored in integer micro-dollars, with INR equivalents shown in usage responses) enforced atomically before calling upstream using a two-phase Reserve → Settle transaction in SQLite, preventing concurrent requests from racing past the cap. All requests — succeeded and failed — are logged synchronously to SQLite so operators or callers can query exact spend, token totals, model breakdowns, and fallback events at any time.

---

## Moving Parts & Request Lifecycle

```text
Client (virtual key: gw_...)
  │
  ▼  POST /v1/chat/completions
[1] Express Middleware (src/app.js)
  │   • Assign X-Request-Id, start latency timer, enforce JSON body size limit
  │   • Extract Bearer token, validate messages/max_tokens/temperature, reject stream: true (400)
  ▼
[2] Rule-Based Router (src/router.js, only when model === "auto")
  │   • Picks cheap (openai/gpt-oss-20b) or capable (openai/gpt-oss-120b) before cost estimate
  │   • Explicit model names bypass routing completely
  ▼
[3] Pre-flight Cost Estimate (src/pricing.js)
  │   • Pick eligible providers from PROVIDER_ORDER (skipping unconfigured ones)
  │   • Compute worst-case reserveMicros across eligible providers (char/4 * 1.1 + max_tokens)
  ▼
[4] Phase 1 — Atomic Auth & Budget Reserve (src/db.js, BEGIN IMMEDIATE)
  │   • SHA-256 hash virtual key -> look up row in api_keys
  │   • Missing -> 401 | Disabled -> 403
  │   • spent_micros + reserved_micros + reserveMicros > budget_micros -> 402 (upstream NEVER called)
  │   • Otherwise: INSERT reservations (id, key_id, reserved_micros, created_at), reserved_micros += reserveMicros, COMMIT
  ▼
[5] Upstream Call w/ Retry & Fallback (src/providers.js)
  │   • Per-provider AbortController timeout (default 15s, covers both fetch and body read)
  │   • 400/422 -> fail fast (no retry, no fallback)
  │   • 401/403/429 -> immediate fallback to next provider (no retry on same provider)
  │   • 5xx/timeout/network -> retry once w/ exponential backoff + jitter, then fall back
  │   • Automatically remaps model name when crossing provider boundaries (e.g. openai/* -> gemini-2.5-flash)
  ▼
[6] Phase 2 — Atomic Settlement & Sync Usage Log (src/db.js, BEGIN IMMEDIATE)
  │   • Delete row from reservations; subtract reserved_micros ONLY if deleted (prevents double-release after TTL sweep)
  │   • On success: spent_micros += actualMicros, INSERT usage_logs (status='ok')
  │   • On failure: INSERT usage_logs (cost=0, status='error'|'timeout')
  ▼
[7] HTTP Response
      • 200: OpenAI-compatible JSON + X-Gateway-Provider / X-Gateway-Model / X-Gateway-Fallback / X-Gateway-Cost-Usd
      • Failure: sanitized 400 / 502 / 504 JSON (never leaks provider keys or raw stack traces)

Background (src/server.js):
  • Startup + every 60s (unref'd interval): sweep reservations older than RESERVATION_TTL_SECONDS (default 120s)
    inside BEGIN IMMEDIATE so crashed in-flight requests release stuck reserved_micros safely.
```

---

## 5 Most Important Decisions

### 1. Stack: Node.js + Express + SQLite (`better-sqlite3`)
- **Options considered**: Python + FastAPI + Postgres; Node.js + TypeScript + Fastify; Go + SQLite; Node.js + plain JS + Express + `better-sqlite3`.
- **Picked**: Node.js 20 + plain JavaScript (ESM) + Express + `better-sqlite3` (WAL mode).
- **Why**: Smallest surface area and fastest iteration for a single weekend, zero build step, built-in `fetch`, `node:crypto`, and `node:test`. Crucially, `better-sqlite3` is synchronous — which makes SQLite `BEGIN IMMEDIATE` transactions trivial to reason about and deadlock-free inside a single Node process.
- **Tradeoff accepted**: No horizontal scaling out of the box (SQLite is single-node file storage) and no static type checking. Both are explicit, conscious weekend cuts.

### 2. Non-Streaming Only (and Rejecting `stream: true`)
- **Options considered**: Full SSE streaming passthrough; non-streaming only (silently ignore `stream`); non-streaming only (explicitly return `400`).
- **Picked**: Non-streaming only, returning `400` if `stream: true` is sent.
- **Why**: With non-streaming, the provider returns exact `usage.prompt_tokens` and `usage.completion_tokens` in one response before we release the budget reservation. Also, if a provider dies mid-stream, SSE fallback is messy because bytes have already been flushed to the client. Rejecting `stream: true` explicitly avoids silently breaking callers expecting SSE frames.
- **Tradeoff accepted**: Higher time-to-first-token (TTFT) and incompatible with chat UIs that require token-by-token streaming.

### 3. Budgeting Unit: Integer USD Micro-Dollars (with INR Display)
- **Options considered**: Request count cap; raw token cap; float USD/INR; integer USD micro-dollars (`1 USD = 1,000,000 micro-dollars`).
- **Picked**: Integer USD micro-dollars internally, converted to USD and INR (`USD_TO_INR` env var) only at serialization time.
- **Why**: Request counts ignore prompt size (a 10-token ping and a 4,000-token essay cost wildly differently). Raw token caps ignore model pricing differences (a GPT-4o token costs ~15–28x an `openai/gpt-oss-20b` token). Floating-point dollars accumulate IEEE-754 rounding errors over thousands of micro-charges. Integer micro-dollars make cost accounting exact, and rounding `Math.ceil` ensures we don't systematically undercharge.
- **Tradeoff accepted**: Static pricing table in `src/pricing.js` drifts whenever providers change prices; an unknown model falls back to a conservative default rate (`₹42 / ₹126` per 1M tokens at `USD_TO_INR=84`) rather than silently charging `₹0`.

### 4. Synchronous Usage Logging (Inside the Settlement Transaction)
- **Options considered**: Fire-and-forget async queue/buffer; separate log writer worker; synchronous write in SQLite inside `settleSuccess` / `settleFailure`.
- **Picked**: Synchronous SQLite write inside the same `BEGIN IMMEDIATE` transaction that updates `spent_micros` and releases `reserved_micros`.
- **Why**: Spend ledger and usage logs can never drift out of sync (no window where `spent_micros` is updated but the log row is dropped on crash, or vice versa). Because SQLite WAL writes take sub-millisecond time on local disk, this adds negligible latency compared to a 300–3,000ms LLM call.
- **Tradeoff accepted**: Every request's tail latency includes a local DB write, and if the DB file is locked or disk is full, the settlement path fails. In a multi-service setup with Postgres/ClickHouse, I'd keep `spent_micros` atomic synchronously and emit detailed telemetry asynchronously via an outbox/queue.

### 5. Virtual Key Storage: SHA-256 Hashing + Prefix
- **Options considered**: Plaintext keys in DB; bcrypt/argon2; SHA-256 hash + short non-secret prefix (`gw_a1b2c3d4`).
- **Picked**: 160-bit random hex keys (`crypto.randomBytes(20)`), returned once at creation, stored as SHA-256 hash (`key_hash`) + `key_prefix`.
- **Why**: A DB dump doesn't leak active API keys. SHA-256 is appropriate here (unlike user passwords) because the key itself already has 160 bits of cryptographic entropy, so brute-forcing is infeasible — and we avoid paying 100ms+ per API request for bcrypt.
- **Tradeoff accepted**: If a caller loses their key, an admin can't recover it — they revoke and issue a new one (the standard Stripe/OpenAI pattern).

---

## First-Principles: Why Enforce Budgets at the Gateway Instead of Trusting Callers?

A caller cannot be the source of truth for its own spend cap for three fundamental reasons:

1. **Blast radius of bugs and compromised clients**: Even honest internal services ship retry loops, runaway agents, and prompt-injection bugs. A client-side counter only protects you when the client code is working as intended — exactly the situation where you least need a circuit breaker. A malicious or leaked caller key can simply omit client-side checks.
2. **Global visibility across concurrent callers**: A single virtual key may be shared across multiple workers, containers, or jobs. Only the central choke point that sees *every* outbound provider call can maintain one consistent ledger and serialize budget checks before money is spent.
3. **Credential isolation**: The real provider key has account-wide billing authority. If callers held it directly, budget enforcement would be physically impossible — they could bypass the gateway completely and drain the entire provider balance. Keeping provider credentials strictly server-side is what turns the gateway's budget check from a polite suggestion into an enforceable boundary.

---

## Concurrency: Two Requests on the Same Near-Exhausted Key

If you do a naive read-check-call-write (`SELECT spent` → check → `fetch(provider)` → `UPDATE spent`), two simultaneous requests on a key with ₹0.168 left and ₹0.126 per call will **both** read `spent = budget - 0.168`, **both** pass the check, **both** call the LLM, and overspend to ₹0.252.

**How I handled it (Two-Phase Reserve → Settle with `BEGIN IMMEDIATE`)**:
- Before calling the provider, Phase 1 opens a synchronous SQLite `BEGIN IMMEDIATE` transaction (acquiring the write lock immediately, before reading). It checks `spent_micros + reserved_micros + reserveMicros <= budget_micros`, and if sufficient, adds `reserveMicros` to `reserved_micros` and commits — in microseconds, *before* the slow network call starts.
- Request A succeeds in reserving and holds the headroom; Request B immediately enters `BEGIN IMMEDIATE`, sees the updated `reserved_micros`, and gets `402 Payment Required` without ever touching the upstream provider.
- Once Request A finishes, Phase 2 releases `reserveMicros` and charges actual token cost (or releases with `cost = 0` if all providers failed).
- Verified by an automated test in `test/gateway.test.js` that fires 6 parallel requests against a key funded for 2.2x a single reservation: exactly 2 return `200`, 4 return `402`, and `reserved_micros` returns to `0`.

**Crash-safe reservation sweep (`reservations` table + TTL)**:
- Each reservation inserts an individual row `(id, key_id, reserved_micros, created_at)` in SQLite alongside incrementing `api_keys.reserved_micros`.
- On startup and every 60 seconds (`setInterval(...).unref()`), `sweepStaleReservations(RESERVATION_TTL_SECONDS)` (default `120s`, larger than max provider timeout × retries) deletes expired rows and subtracts their `reserved_micros` inside a single `BEGIN IMMEDIATE` transaction.
- Normal settlement deletes its own `reservations` row first and **only** subtracts `reserved_micros` if `changes > 0` — preventing double-release if a slow request settles after its reservation was already swept, while still charging real `actual_micros` so spend is never lost.
- This replaces a blunt boot-time `UPDATE api_keys SET reserved_micros = 0`, which could silently drop active reservations if restarted with overlapping traffic.

**Persistent volume rationale (Fly.io)**:
- Because SQLite stores keys, budgets, reservations, and usage logs in a single file (`DB_PATH=/data/gateway.db`), deploying on an ephemeral filesystem (like Render's free tier) wipes all keys and spend history on every restart or redeploy.
- Deploying on Fly.io with a mounted persistent volume (`gateway_data` → `/data`), a **single machine** (`auto_stop_machines = false`, no autoscaling), and non-root write permissions keeps state durable across redeploys while keeping cold starts fast.

**Admin key lookup security**:
- `GET /admin/usage` accepts only non-secret `?key_id=<id>` and explicitly rejects `?key=gw_...` with `400`, because raw API keys in URL query strings get captured in reverse-proxy, load-balancer, and hosting access logs.

**Known edge case**: The pre-flight estimate uses `chars / 4 * 1.1`. On unusually token-dense inputs (e.g., certain code/non-Latin text), actual `prompt_tokens` can exceed the estimate. Phase 2 always charges the *real* `actual_micros` (never capping at `reserve_micros`) so accounting stays truthful; that key could briefly overshoot by a tiny fraction on that one request and will be blocked with `402` on every subsequent request.

---

## Fallback Policy and Why

Configured via `PROVIDER_ORDER` (default: `groq,gemini`), with per-provider `AbortController` timeout (`15000ms`), `PROVIDER_MAX_RETRIES=1`, and exponential backoff + jitter (`250ms` base).

| Upstream Condition | Action | Why |
| --- | --- | --- |
| `400` / `422` (bad payload) | **Fail fast** (`400`, no retry, no fallback) | Caller's request is invalid; sending it to another provider wastes latency and money. |
| `429` (rate limit) | **Immediate fallback** (no retry on same provider) | Retrying a rate-limited provider usually burns more time and gets another `429`. Better tail latency to shift to the healthy secondary immediately. |
| `401` / `403` (bad provider key) | **Immediate fallback** (log server error, no retry) | Indicates a misconfigured/revoked server secret for one provider; retrying won't fix it, while a healthy secondary keeps callers working. |
| `5xx` / timeout / network error | **Retry once**, then **fallback** | Handles brief blips without unnecessarily changing model/provider, while bounding worst-case latency. |
| All providers exhausted | Return `504` (if all timed out) or `502`, release reservation, log failure at `₹0` | Never charge callers for failed upstream calls, and never silently fake an LLM response. |

The **mock provider** is disabled by default (`ENABLE_MOCK_FALLBACK=false`) so production never pretends a fake echo string is a real LLM response.

---

## What I Deliberately Did NOT Build (and Why)

- **Streaming (SSE)**: Clean atomic cost settlement and mid-request fallback matter more than TTFT for a minimal gateway.
- **Polished frontend / dashboard**: Not scored; `GET /admin/usage` and `GET /v1/usage` answer spend questions directly.
- **Multi-tenant RBAC / OAuth / user signup**: Virtual keys + one `ADMIN_API_KEY` cover the core requirement without auth bloat.
- **Semantic or exact response caching**: Adds cache-invalidation bugs, privacy risks (cross-caller leakage), and extra infrastructure (embeddings/Redis) without being required.
- **Rate limiting (RPM/TPM)**: Budgets cap total spend, not burst rate. Worth adding next, deliberately cut for weekend scope.
- **Stretch goals (Ollama / semantic cache)**: Skipped in favor of a rock-solid core + **one** stretch feature: the rule-based cheap-vs-capable router (below).
- **Boilerplate**: Built from scratch with no starter template.

---

## Router (Stretch)

When a caller sends `"model": "auto"` (or omits `model`), `src/router.js` (`route(body, options)`) picks between `ROUTER_CHEAP_MODEL` (default `openai/gpt-oss-20b`) and `ROUTER_CAPABLE_MODEL` (default `openai/gpt-oss-120b`) **before** budget reservation so the reservation estimate uses the routed model's price. If the caller passes any explicit model name, routing is skipped completely.

**Policy (`rules-v1`)** — escalates to the capable model if **any** rule fires:
- `max_tokens > ROUTER_MAX_TOKENS_CHEAP` (default `300`)
- More than 6 messages in conversation history
- System prompt longer than 500 characters
- Total prompt characters `> ROUTER_LONG_PROMPT_CHARS` (default `1500`)
- Prompt contains a code fence (```` ``` ````)
- Prompt contains reasoning/coding keywords (`step by step`, `analyze` / `analyse`, `prove`, `debug`, `refactor`, `explain why`)
- Otherwise → cheap model (`reason: "short simple prompt"`).

Cross-provider fallback still works unchanged: if Groq fails after routing to `openai/*`, `resolveModelForProvider` remaps cleanly to the fallback provider's default model (e.g., `gemini-2.5-flash`).

**Why rules over a classifier model**:
- **Zero cost & zero added latency**: Pure in-process string/number checks take microseconds; an LLM or local classifier call adds network/compute overhead and its own failure mode on every request.
- **Deterministic & explainable**: Every decision produces a concrete `route_reason` logged in `usage_logs` and echoed in `X-Gateway-Route-Reason` / `X-Gateway-Routed-Model` headers. Easy to audit and debug without inspecting opaque probability scores.

**How savings are measured**:
- For every routed request served by the first-choice provider, `usage_logs` stores `requested_model`, `route_reason`, and `baseline_cost_micros` (what the **exact same `prompt_tokens` and `completion_tokens`** would have cost on `ROUTER_CAPABLE_MODEL`).
- *Caveat:* Estimated savings are only computed for routed requests served by the first-choice provider without fallback and not on `mock`; fallback and mock rows store `baseline_cost_micros = NULL` and are excluded from `estimated_savings_micros`.
- `GET /admin/usage?key_id=...` reports `routed_requests`, `cheap_count`, `capable_count`, and `estimated_savings_micros` (plus USD and INR equivalents), computed as `sum(baseline_cost_micros - cost_micros)` over succeeded routed requests.

**What it gets wrong**:
- **False negatives (under-routing)**: A short, terse prompt without trigger keywords (e.g., *"Solve the halting problem"*) gets sent to the cheap model and may return a weaker answer.
- **False positives (over-routing)**: A harmless prompt that happens to contain the word `"debug"` or a small code snippet gets escalated to the capable model unnecessarily.
- **No feedback loop**: The router never learns whether a cheap response was actually good enough or if the caller immediately retried/re-asked. Also, counterfactual savings assume the capable model would emit the exact same token count, which is only an approximation.

**What I'd do next**:
- Log caller retries/overrides on short prompts to tune thresholds and keyword lists from real traffic.
- Optionally add a lightweight classifier model (or per-key routing profiles) only after collecting baseline accuracy/latency data showing rules aren't sufficient.

---

## The Decision I'm Least Confident About: Pre-Flight Worst-Case Reservation Using `max_tokens`

**Argument for keeping it**: It is the only way to guarantee concurrent requests can't race past a hard budget without knowing output length in advance. It is simple, deterministic, and easy to explain. Reserving the worst case across eligible fallback providers also ensures falling back from Groq (`openai/gpt-oss-20b`, `₹30.24/1M` out) to Gemini (`gemini-2.5-flash`, `₹210/1M` out) can't silently blow past the cap. *(All ₹ values shown at `USD_TO_INR=84`; stored internally in integer USD micro-dollars.)*

**Argument against it**: It over-blocks near the budget limit. In my live concurrency test on Fly.io (`node scripts/concurrency-live.js`), reserving `max_tokens: 512` at Gemini's fallback rate locked **`₹0.1079` per request**, while the 2 real Groq calls only cost **`₹0.0089` combined** (`~₹0.0045` each — ~24x lower than reserved). If a caller omits `max_tokens` or sends `max_tokens: 4096` for a short reply, a key with plenty of real headroom left can still get a **false-positive `402`**. It also relies on a crude `chars / 4` approximation instead of a real tokenizer.

**What I'd do next**: Keep Reserve → Settle (so unused budget is always refunded on completion), but replace the blunt worst-case estimate with a tighter estimator — a real tokenizer for input plus a rolling per-key/model historical average (or p95) for output tokens, optionally paired with a tiny soft overdraft buffer once per key.

---

## Where It Breaks & What I'd Do With One More Week

### Known limitations
- Token estimator (`chars / 4 * 1.1`) can under-reserve for token-dense input (e.g., emojis, non-Latin text, or dense code): one request may slightly overshoot the cap, and later requests get `402`.
- Router keyword regex uses word boundaries and misses inflections/hyphenated forms like `"debugging"` and `"step-by-step"`.
- When only a single provider is configured and it returns `429`, the gateway surfaces `502` (`all_providers_failed`) instead of `429`.
- SQLite is single-instance only (its write lock is process/file-local, so horizontal scaling is not supported).

### Where it breaks
1. **Single instance only**: SQLite's write lock is process/file-local, so horizontal scaling across 2+ machines breaks shared budgets and risks `SQLITE_BUSY` or split state.
2. **Crash recovery window**: After a hard crash mid-request, budget held by that crashed reservation remains unavailable for up to `RESERVATION_TTL_SECONDS` (default 120s) plus up to 60s until the next sweep tick.
3. **Estimate-based reservation can over-block near the limit**: Pre-flight worst-case reservation using `max_tokens` (and `chars / 4`) can temporarily lock more budget than a short completion actually uses, causing false-positive `402`s when concurrency is high and remaining balance is tight.
4. **No streaming**: `stream: true` is rejected with `400`.
5. **No rate limiting (RPM/TPM)**: Budgets cap total spend, not burst request rate; one noisy caller can still burn through shared upstream provider quotas.
6. **No key rotation**: Revoking a leaked key requires deleting/disabling it and issuing a new key; there is no overlapping grace period for dual active keys.
7. **No automated tests against real providers**: `npm test` runs against local mock HTTP upstream servers only; live provider behavior (Groq/Gemini response quirks and latency) is checked manually via `scripts/smoke-test.sh` and `scripts/concurrency-live.js`.

### What I'd do with one more week
1. **Migrate to Postgres**: Replace SQLite with managed PostgreSQL using atomic conditional updates (`UPDATE api_keys SET spent_micros = spent_micros + $est WHERE id = $id AND spent_micros + $est <= budget_micros` or a lease-backed `reservations` table) so the gateway can run multiple replicas safely behind a load balancer.
2. **Add streaming support**: Pass through SSE chunks and settle token usage from the final usage chunk (`stream_options: { include_usage: true }`).
3. **Add per-key rate limits**: Token-bucket RPM/TPM limits per virtual key before hitting upstream providers.
4. **Async logging via a queue**: Keep the atomic budget balance update synchronous, and ship detailed request/audit logs asynchronously to a queue/analytics store to decouple logging latency and failure modes from the hot path.
5. **Alerting**: Add alerts/webhooks for budget thresholds (e.g., 80% / 100%), sustained upstream `429`/`5xx`/fallback spikes, and misconfigured provider keys (`401`/`403`).

# AI Usage Log (`AI-LOG.md`)

I used AI heavily to move fast on a weekend take-home — most of the initial boilerplate, tests, scripts, and deployment config were generated with AI assistance — and then drove the architecture decisions, production hardening, live debugging, and verification myself. Everything below reflects what actually happened during this build.

## AI Tools & Models Used

- **Antigravity coding agent (Gemini Helium)**: Used to scaffold the Node.js/Express/SQLite codebase, implement the modules in `src/` (config, pricing, crypto, logger, SQLite store, provider fallback engine, rule-based router, Express routes), write the `node:test` integration test suite (`test/gateway.test.js`), write `scripts/smoke-test.sh` and `scripts/concurrency-live.js`, create `Dockerfile`, `fly.toml`, and `render.yaml`, and draft the initial docs. I also used it to debug live Fly.io logs and look up current Groq/Gemini model IDs and token pricing.
- **Claude (chat):** Used for architecture planning (reserve-then-settle budget design, fallback policy), writing prompts for the Antigravity agent, reviewing the generated output for risks (ephemeral disk, raw key in URL, reservations leaking on crash), and planning the deployment and submission. I reviewed and tested everything it produced myself.

## Where the AI Was Wrong or Misleading (and How I Caught It)

1. **Deprecated default model names broke the first live deploy.**  
   All 9 local tests passed (because they run against local mock HTTP servers), so the first Fly.io deploy looked completely healthy on `/health`. The moment I ran `./scripts/smoke-test.sh` against real Groq and Gemini endpoints, Step 3 failed with `502 (All configured LLM providers failed)`. Checking `fly logs` showed why:
   - Groq rejected both `llama-3.1-8b-instant` and `llama-3.3-70b-versatile` as non-existent/inaccessible for my key.
   - Gemini returned `HTTP 404` for `gemini-2.0-flash`.  
   **Fix:** Queried the live `/models` endpoints directly with my keys, picked active models (`openai/gpt-oss-20b` cheap, `openai/gpt-oss-120b` capable on Groq; `gemini-2.5-flash` on Gemini), updated `src/pricing.js` with verified per-1M-token prices, and added `openai/` and `qwen/` to `MODEL_OWNER_PREFIXES` in `src/providers.js` so cross-provider fallback still remaps cleanly to Gemini instead of sending Groq's model ID to Google. Re-deployed and re-ran both live scripts until all checks passed.

2. **Retired Fly.io region (`bom`) in the initial `fly.toml`.**  
   The generated `fly.toml` and README pointed to Mumbai (`bom`). When I ran `fly launch --no-deploy`, Fly warned `region bom is retired, using sin instead`. **Fix:** Created the persistent volume in `sin` (`fly volumes create gateway_data --region sin --size 1`) and updated the docs to match `fly.toml`.

3. **Secret redaction test didn't actually assert redaction.**  
   In the first draft of `test/gateway.test.js`, the test titled `"admin disable/update key and secret redaction"` sent an upstream error containing a fake `sk-...` key and checked HTTP `502` and `status === 'error'`, but never asserted that the secret was actually stripped from the response body or `usage_logs.error_message`. Tightened the test to assert both explicitly.

4. **Raw key in URL and blunt boot-time reservation reset in v1.**  
   The initial version accepted `GET /admin/usage?key=gw_...` (which leaks virtual keys into host/proxy access logs) and cleared all `reserved_micros` on startup with a blunt `UPDATE`. I hardened both before deploying: removed `?key=` completely (keeping only `?key_id=`), and added a dedicated `reservations` table with timestamped rows and a 60s TTL sweep (`RESERVATION_TTL_SECONDS=120`) that prevents double-release on late settlements.

5. **Minor note on sandbox behavior.**  
   During local setup, `npm install` and `npm test` initially failed with `E403` / `EPERM` on `127.0.0.1` because of the agent's sandbox blocking network and loopback sockets — not a bug in the app code, just needed to be run outside the sandbox.

## Where I Overrode the AI's Suggestion (and Why)

1. **Stack choice (Node.js + plain JS instead of Python + FastAPI).**  
   The AI recommended Python + FastAPI + SQLite as its default option. I chose Node.js + plain JavaScript (ESM) + Express + SQLite instead because it's the stack I'm most comfortable reading, debugging, and defending line-by-line on a call without a build step.

2. **Deployment target (Fly.io with a persistent volume instead of Render free tier).**  
   The AI initially set up Render (`render.yaml`) as the recommended free deploy option. Because Render's free tier uses an ephemeral filesystem that wipes SQLite data on every redeploy, I switched the primary deployment to Fly.io (`fly.toml`) with a 1 GB mounted volume (`gateway_data` → `/data`), locked to a single machine with `auto_stop_machines = false`, while keeping `render.yaml` with a clear warning comment.

3. **Focused scope + one stretch feature (rule-based router).**  
   Instead of adding multiple stretch features or a frontend, I kept the core minimal and added only the deterministic rule-based cheap-vs-capable router (`model: "auto"` in `src/router.js`) with counterfactual savings tracking.

4. **No raw keys in URLs & safe crash recovery.**  
   As noted above, I explicitly removed `?key=gw_...` query-string lookup and replaced the boot-time reservation reset with a per-reservation TTL sweep.

## How I Stayed in Control of Code I Didn't Type by Hand

- **Secrets & hygiene:** Kept all real credentials strictly in `.env` (gitignored) locally and in `fly secrets set` in production — never in `fly.toml`, `render.yaml`, or git. Verified `git status` before pushing and grepped the repo for key prefixes (`gsk_`, `AIza`, `sk-`, `gw_`) to confirm only synthetic test strings exist. When I accidentally pasted the generated `ADMIN_API_KEY` into a terminal dump during setup, I immediately rotated it on Fly.io (`fly secrets set ADMIN_API_KEY=...`) and updated local `.env`.
- **Virtual key auth:** Checked `src/crypto.js` and `src/app.js` to confirm virtual keys use `crypto.randomBytes(20)`, are returned only once on creation, are stored solely as SHA-256 hashes (`key_hash`) plus a short prefix (`key_prefix`), and admin auth uses `crypto.timingSafeEqual`.
- **Budget & concurrency logic:** Verified `reserveBudgetTx`, `settleSuccessTx`, `settleFailureTx`, and `sweepStaleReservationsTx` in `src/db.js` use integer micro-dollars (no floats) and synchronous `BEGIN IMMEDIATE` transactions, and verified them both locally (`npm test`, 9/9 passing) and live on Fly.io.
- **Live verification on production (`https://minimal-llm-gateway.fly.dev`):**
  - `./scripts/smoke-test.sh` → **6/6 PASS** (`GET /health`, create key, real Groq `openai/gpt-oss-20b` completion with 93 tokens / `₹0.0016` at `₹84/USD`, invalid key `401`, over-budget `402`, `GET /admin/usage?key_id=...`).
  - `node scripts/concurrency-live.js` → fired 8 parallel requests against a key funded for ~2 requests (`₹0.2375`); got **2 × `200`, 6 × `402`**, `spent = ₹0.0089`, `reserved = ₹0`. A later re-run after the final deploy gave 3 × 200 and 5 × 402, with spend far below the budget and reserved = 0. One early request settled and refunded its unused reservation before the last ones arrived, so the exact split depends on timing; the invariant (spent <= budget, reserved returns to 0) held in both runs.
  - Restarted the Fly machine (`fly apps restart minimal-llm-gateway`) and verified previously created keys persisted from `/data/gateway.db`.
  - Confirmed `GET /health` reports both `groq:openai/gpt-oss-20b` and `gemini:gemini-2.5-flash`.

## Something I Had to Learn From Scratch This Weekend

- **Two-phase Reserve → Settle and SQLite `BEGIN IMMEDIATE`:** Before this project I would have written a naive `SELECT spent` → call LLM → `UPDATE spent`, which silently overspends when two requests arrive at the same time. I learned why SQLite needs `BEGIN IMMEDIATE` (acquiring the write lock before reading), why you have to reserve worst-case cost *before* the upstream HTTP call and settle actual tokens afterward, and why a separate `reservations` table with a TTL sweep is needed so a mid-request crash doesn't permanently lock a key's budget (and how deleting the reservation row first avoids double-release on late settlements).
- **Deploying SQLite safely with Fly.io:** I installed `flyctl` and learned the full flow from scratch — `fly launch --no-deploy`, mounting a persistent volume in the app's region (and hitting the `bom` → `sin` retirement live), setting non-root ownership on `/data` inside the Dockerfile, locking to 1 machine (`fly scale count 1`), setting secrets separately from `fly.toml` env vars so `PORT`/`DB_PATH` aren't overridden, and reading structured JSON logs via `fly logs` to catch real provider errors. I also accidentally ran `fly launch` from my home directory (`~`) once, noticed the missing Dockerfile error, re-ran it inside the project folder, and cleaned up the stray app afterward (`fly apps destroy`).

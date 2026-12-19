# AI Usage Log (`AI-LOG.md`)

> Note: Keep this log strictly honest before submitting — replace the `[TODO]` markers with your own firsthand observations, edits, and deployment checks.

## AI Tools & Models Used

- **Antigravity coding agent (Gemini Helium)** — used to scaffold the Node.js/Express/SQLite project, write the initial modules (`src/config.js`, `src/pricing.js`, `src/crypto.js`, `src/logger.js`, `src/db.js`, `src/providers.js`, `src/app.js`, `src/server.js`), write the `node:test` integration test suite (`test/gateway.test.js`), generate `Dockerfile` / `render.yaml`, and draft initial documentation (`README.md`, `DECISIONS.md`, `AI-LOG.md`).
- `[TODO: add any other AI tools/models you used for research, debugging, or deployment]`

## Where the AI Was Wrong or Misleading (and How I Caught It)

During this build:
1. **Test assertion gap on secret redaction**: In the first draft of `test/gateway.test.js`, the test titled `"admin disable/update key and secret redaction"` sent an upstream error containing a fake `sk-...` key, asserted `502` and `status === 'error'`, **but never actually asserted that the fake secret was absent from the HTTP response body or `usage_logs.error_message`**. Caught while reviewing the generated test before finalizing — tightened the test to explicitly verify `failBody.includes('sk-abcdef...') === false` and `error_message` does not contain the secret.
2. **Environment-specific sandbox assumption**: The initial `npm install` and `npm test` runs failed in the restricted sandbox (`E403` to npm registry and `EPERM` connecting to `127.0.0.1` loopback), confirming that verifying networking/tests required running outside the sandbox with explicit permission rather than changing application code.
3. `[TODO: add any mistake you personally caught while testing against real Groq/Gemini APIs or deploying]`

## Where I Overrode the AI's Suggestion (and Why)

1. **Stack selection**: The AI initially recommended **Python + FastAPI + SQLite (WAL)** as its default option. I explicitly overrode that to **Node.js + plain JavaScript + Express + SQLite**, because that is the stack I know best and can most confidently read, debug, and defend line-by-line in a follow-up interview.
2. **Scope / Mock fallback**: `[TODO: note any other change you made while reviewing — e.g., switching default providers, changing budget limits, tweaking error codes, or removing anything you couldn't explain.]`

## How I Stayed in Control of Code I Didn't Type by Hand

- **Secrets**: Verified `.env` is ignored in `.gitignore`, `.env.example` contains only empty placeholders, real keys are only read in `src/config.js` and attached in `Authorization` headers inside `src/providers.js`, and `src/logger.js` redacts known key prefixes (`gw_`, `gsk_`, `AIza`, `sk-`) and header names.
- **Virtual keys**: Inspected `src/crypto.js` and `src/app.js` to confirm virtual keys are generated with `crypto.randomBytes`, returned once on creation, hashed with SHA-256 before persistence, and compared with `crypto.timingSafeEqual` on admin routes.
- **Budget & concurrency logic**: Reviewed `reserveBudgetTx` and `settleSuccessTx` / `settleFailureTx` in `src/db.js` to verify they use `better-sqlite3`'s `.immediate()` (`BEGIN IMMEDIATE`) and integer micro-dollars (no floats), and ran the 6-way concurrent request test in `test/gateway.test.js`.
- **Provider call & fallback**: Walked through `executeWithFallback` in `src/providers.js` to trace exact HTTP status handling (`400`/`422` fail fast, `401`/`403`/`429` immediate fallback, `5xx`/timeout retry once then fallback) and model remapping when crossing provider boundaries.
- `[TODO: note any manual curl/live-provider checks you ran yourself]`

## Something I Had to Learn From Scratch This Weekend

- `[TODO: write honestly in your own words — e.g., SQLite WAL + BEGIN IMMEDIATE transactions vs. deferred transactions, two-phase Reserve/Settle budget accounting for concurrent requests, AbortController timeouts with fetch, or deploying a Dockerized Node app to Render/Fly.io — and how you got up to speed.]`

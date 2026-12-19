#!/usr/bin/env bash
set -euo pipefail

# Live smoke test for the Minimal LLM Gateway.
# Usage:
#   BASE_URL=https://your-app.fly.dev ADMIN_API_KEY=... ./scripts/smoke-test.sh
#
# Never prints ADMIN_API_KEY, raw virtual keys, or upstream provider keys.

if [[ -z "${BASE_URL:-}" ]]; then
  echo "ERROR: BASE_URL env var is required (e.g. BASE_URL=https://your-app.fly.dev)" >&2
  exit 1
fi
if [[ -z "${ADMIN_API_KEY:-}" ]]; then
  echo "ERROR: ADMIN_API_KEY env var is required" >&2
  exit 1
fi

BASE_URL="${BASE_URL%/}"
SMOKE_BUDGET_USD="${SMOKE_BUDGET_USD:-0.0002}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

FAILURES=0

pass() { echo "PASS [$1]: $2"; }
fail() { echo "FAIL [$1]: $2"; FAILURES=$((FAILURES + 1)); }

json_get() {
  local file="$1"
  local expr="$2"
  node -e "const fs=require('fs'); const d=JSON.parse(fs.readFileSync(process.argv[1],'utf8')); const v=($expr); process.stdout.write(v===undefined||v===null?'':String(v));" "$file"
}

header_get() {
  local file="$1"
  local name="$2"
  awk -F': ' -v h="$(echo "$name" | tr '[:upper:]' '[:lower:]')" '
    tolower($1) == h { gsub(/\r/, "", $2); val=$2 }
    END { print val }
  ' "$file"
}

# 1. GET /health
HEALTH_CODE=$(curl -sS -o "$TMP_DIR/health.json" -w "%{http_code}" "$BASE_URL/health" || echo "000")
if [[ "$HEALTH_CODE" == "200" ]]; then
  PROVIDERS=$(json_get "$TMP_DIR/health.json" "(d.providers||[]).map(p=>p.name).join(',')")
  pass "1/6 GET /health" "HTTP 200 (providers: ${PROVIDERS:-none})"
else
  fail "1/6 GET /health" "Expected HTTP 200, got $HEALTH_CODE"
  exit 1
fi

# 2. Create a virtual key with a small budget
CREATE_CODE=$(curl -sS -o "$TMP_DIR/create.json" -w "%{http_code}" \
  -X POST "$BASE_URL/admin/keys" \
  -H "Content-Type: application/json" \
  -H "X-Admin-Key: $ADMIN_API_KEY" \
  -d "{\"name\":\"smoke-test-$(date +%s)\",\"budget_usd\":$SMOKE_BUDGET_USD}" || echo "000")

if [[ "$CREATE_CODE" == "201" ]]; then
  KEY_ID=$(json_get "$TMP_DIR/create.json" "d.id")
  KEY_PREFIX=$(json_get "$TMP_DIR/create.json" "d.key_prefix")
  VIRTUAL_KEY=$(json_get "$TMP_DIR/create.json" "d.key")
  pass "2/6 POST /admin/keys" "Created key_id=$KEY_ID prefix=$KEY_PREFIX budget_usd=$SMOKE_BUDGET_USD"
else
  fail "2/6 POST /admin/keys" "Expected HTTP 201, got $CREATE_CODE"
  exit 1
fi

# 3. Successful chat completion
CHAT_CODE=$(curl -sS -D "$TMP_DIR/chat.headers" -o "$TMP_DIR/chat.json" -w "%{http_code}" \
  -X POST "$BASE_URL/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $VIRTUAL_KEY" \
  -d '{"model":"auto","messages":[{"role":"user","content":"Reply with the word ok."}],"max_tokens":16}' || echo "000")

if [[ "$CHAT_CODE" == "200" ]]; then
  USED_PROVIDER=$(header_get "$TMP_DIR/chat.headers" "X-Gateway-Provider")
  USED_MODEL=$(header_get "$TMP_DIR/chat.headers" "X-Gateway-Model")
  USED_FALLBACK=$(header_get "$TMP_DIR/chat.headers" "X-Gateway-Fallback")
  COST_USD=$(header_get "$TMP_DIR/chat.headers" "X-Gateway-Cost-Usd")
  pass "3/6 POST /v1/chat/completions" "HTTP 200 provider=${USED_PROVIDER:-unknown} model=${USED_MODEL:-unknown} fallback=${USED_FALLBACK:-false} cost_usd=${COST_USD:-unknown}"
else
  ERR_MSG=$(json_get "$TMP_DIR/chat.json" "d.error&&d.error.message" 2>/dev/null || echo "request failed")
  fail "3/6 POST /v1/chat/completions" "Expected HTTP 200, got $CHAT_CODE ($ERR_MSG)"
fi

# 4. Invalid virtual key -> expect 401
BAD_CODE=$(curl -sS -o "$TMP_DIR/bad.json" -w "%{http_code}" \
  -X POST "$BASE_URL/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer gw_invalid_smoke_test_key" \
  -d '{"messages":[{"role":"user","content":"hi"}],"max_tokens":8}' || echo "000")

if [[ "$BAD_CODE" == "401" ]]; then
  pass "4/6 Invalid key check" "HTTP 401 as expected"
else
  fail "4/6 Invalid key check" "Expected HTTP 401, got $BAD_CODE"
fi

# 5. Exhaust budget -> expect 402
GOT_402="false"
LAST_CODE="000"
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  LAST_CODE=$(curl -sS -o "$TMP_DIR/exhaust.json" -w "%{http_code}" \
    -X POST "$BASE_URL/v1/chat/completions" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $VIRTUAL_KEY" \
    -d '{"model":"auto","messages":[{"role":"user","content":"Budget exhaustion smoke test."}],"max_tokens":4096}' || echo "000")
  if [[ "$LAST_CODE" == "402" ]]; then
    GOT_402="true"
    break
  fi
done

if [[ "$GOT_402" == "true" ]]; then
  pass "5/6 Budget exhaustion" "HTTP 402 returned after exhausting budget (attempt $attempt)"
else
  fail "5/6 Budget exhaustion" "Did not receive HTTP 402 within 10 attempts (last code: $LAST_CODE)"
fi

# 6. GET /admin/usage?key_id=... (never passing raw key in URL)
USAGE_CODE=$(curl -sS -o "$TMP_DIR/usage.json" -w "%{http_code}" \
  -H "X-Admin-Key: $ADMIN_API_KEY" \
  "$BASE_URL/admin/usage?key_id=$KEY_ID" || echo "000")

if [[ "$USAGE_CODE" == "200" ]]; then
  SPENT_USD=$(json_get "$TMP_DIR/usage.json" "d.totals.spent_usd")
  RESERVED_USD=$(json_get "$TMP_DIR/usage.json" "d.totals.reserved_usd")
  TOTAL_REQ=$(json_get "$TMP_DIR/usage.json" "d.totals.total_requests")
  TOTAL_TOK=$(json_get "$TMP_DIR/usage.json" "d.totals.total_tokens")
  pass "6/6 GET /admin/usage?key_id=..." "HTTP 200 requests=$TOTAL_REQ tokens=$TOTAL_TOK spent_usd=$SPENT_USD reserved_usd=$RESERVED_USD"
else
  fail "6/6 GET /admin/usage?key_id=..." "Expected HTTP 200, got $USAGE_CODE"
fi

echo ""
if [[ "$FAILURES" -eq 0 ]]; then
  echo "SMOKE TEST PASSED (6/6 steps succeeded, key_id=$KEY_ID)."
  exit 0
else
  echo "SMOKE TEST FAILED ($FAILURES step(s) failed, key_id=$KEY_ID)."
  exit 1
fi

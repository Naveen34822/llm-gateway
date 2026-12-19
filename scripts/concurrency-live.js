#!/usr/bin/env node
/**
 * Live concurrency test against a deployed gateway URL.
 * Creates a virtual key funded for ~2 requests, fires 8 concurrent requests,
 * and prints the HTTP status distribution + final spend from GET /admin/usage?key_id=...
 *
 * Usage:
 *   BASE_URL=https://your-app.fly.dev ADMIN_API_KEY=... node scripts/concurrency-live.js
 *
 * Optional env vars:
 *   CONCURRENCY_BUDGET_USD  Override the auto-calculated 2.2x request budget.
 *   CONCURRENCY_MAX_TOKENS  max_tokens per request (default: 512).
 *   CONCURRENCY_REQUESTS    Number of simultaneous requests (default: 8).
 */

import { estimateWorstCaseCostMicros, microsToUsd } from '../src/pricing.js';

const BASE_URL = (process.env.BASE_URL || '').replace(/\/+$/, '');
const ADMIN_API_KEY = (process.env.ADMIN_API_KEY || '').trim();
const NUM_REQUESTS = Math.max(2, Number.parseInt(process.env.CONCURRENCY_REQUESTS || '8', 10));
const MAX_TOKENS = Math.max(16, Number.parseInt(process.env.CONCURRENCY_MAX_TOKENS || '512', 10));

if (!BASE_URL || !ADMIN_API_KEY) {
  console.error('ERROR: BASE_URL and ADMIN_API_KEY env vars are required.');
  process.exit(1);
}

const MESSAGES = [{ role: 'user', content: 'Say hello in one short sentence.' }];

async function main() {
  // 1. Inspect active providers from /health to size the 2-request budget accurately.
  const healthRes = await fetch(`${BASE_URL}/health`);
  if (!healthRes.ok) {
    throw new Error(`GET /health failed with HTTP ${healthRes.status}`);
  }
  const health = await healthRes.json();
  const providers = health.providers || [];
  if (providers.length === 0) {
    throw new Error('No active providers reported by /health.');
  }

  const perReqReserveMicros = Math.max(
    ...providers.map((p) => estimateWorstCaseCostMicros(p.default_model, MESSAGES, MAX_TOKENS))
  );

  // Fund for ~2.2x one worst-case reservation so at most 2 concurrent requests can pass Phase 1.
  const autoBudgetUsd = microsToUsd(Math.floor(perReqReserveMicros * 2.2));
  const budgetUsd = process.env.CONCURRENCY_BUDGET_USD
    ? Number.parseFloat(process.env.CONCURRENCY_BUDGET_USD)
    : autoBudgetUsd;

  console.log(`Target: ${BASE_URL}`);
  console.log(`Providers: ${providers.map((p) => `${p.name}:${p.default_model}`).join(', ')}`);
  console.log(`Estimated per-request reserve: $${microsToUsd(perReqReserveMicros)} (max_tokens=${MAX_TOKENS})`);
  console.log(`Creating key with budget_usd=$${budgetUsd} (~2 requests)...`);

  // 2. Create virtual key via admin API.
  const createRes = await fetch(`${BASE_URL}/admin/keys`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Key': ADMIN_API_KEY,
    },
    body: JSON.stringify({ name: `concurrency-live-${Date.now()}`, budget_usd: budgetUsd }),
  });
  if (!createRes.ok) {
    throw new Error(`POST /admin/keys failed with HTTP ${createRes.status}`);
  }
  const created = await createRes.json();
  const keyId = created.id;
  const virtualKey = created.key;

  console.log(`Created key_id=${keyId} prefix=${created.key_prefix}`);
  console.log(`Firing ${NUM_REQUESTS} concurrent POST /v1/chat/completions requests...`);

  // 3. Fire all requests simultaneously.
  const results = await Promise.all(
    Array.from({ length: NUM_REQUESTS }, async (_, idx) => {
      const start = Date.now();
      const res = await fetch(`${BASE_URL}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${virtualKey}`,
        },
        body: JSON.stringify({
          model: 'auto',
          messages: MESSAGES,
          max_tokens: MAX_TOKENS,
        }),
      });
      await res.text().catch(() => '');
      return {
        idx: idx + 1,
        status: res.status,
        provider: res.headers.get('x-gateway-provider') || '',
        latencyMs: Date.now() - start,
      };
    })
  );

  // 4. Tally results.
  const counts = {};
  for (const r of results) {
    counts[r.status] = (counts[r.status] || 0) + 1;
  }

  console.log('\nStatus distribution:');
  for (const [status, count] of Object.entries(counts).sort()) {
    console.log(`  HTTP ${status}: ${count}`);
  }

  // 5. Fetch final usage using key_id (never raw key in URL).
  const usageRes = await fetch(`${BASE_URL}/admin/usage?key_id=${encodeURIComponent(keyId)}`, {
    headers: { 'X-Admin-Key': ADMIN_API_KEY },
  });
  if (!usageRes.ok) {
    throw new Error(`GET /admin/usage failed with HTTP ${usageRes.status}`);
  }
  const usage = await usageRes.json();

  console.log('\nFinal usage:');
  console.log(`  key_id:       ${keyId}`);
  console.log(`  budget_usd:   $${usage.totals.budget_usd}`);
  console.log(`  spent_usd:    $${usage.totals.spent_usd}`);
  console.log(`  reserved_usd: $${usage.totals.reserved_usd}`);
  console.log(`  remaining_usd:$${usage.totals.remaining_usd}`);
  console.log(`  requests:     ${usage.totals.total_requests} (ok=${usage.totals.succeeded_requests}, failed=${usage.totals.failed_requests})`);

  const okCount = counts[200] || 0;
  const blockedCount = counts[402] || 0;
  if (okCount <= 2 && blockedCount > 0 && usage.totals.reserved_micros === 0) {
    console.log(`\nPASS: Atomic budget enforcement held (${okCount} succeeded, ${blockedCount} blocked with 402, reserved_usd=0).`);
  } else {
    console.log(`\nCHECK: Review distribution above (ok=${okCount}, 402=${blockedCount}, reserved_usd=${usage.totals.reserved_usd}).`);
    if (okCount > 2) process.exit(1);
  }
}

main().catch((err) => {
  console.error('ERROR:', err.message);
  process.exit(1);
});

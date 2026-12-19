import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createApp } from '../src/app.js';
import { createStore } from '../src/db.js';
import { createLogger } from '../src/logger.js';
import { loadConfig } from '../src/config.js';
import { hashKey } from '../src/crypto.js';
import { calculateCostMicros, estimateWorstCaseCostMicros, microsToUsd } from '../src/pricing.js';
import { route } from '../src/router.js';

function startHttpServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function jsonResponse(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

async function setupGateway({
  groqBaseUrl,
  geminiBaseUrl,
  groqKey = 'gsk_test_secret_1234567890',
  geminiKey = 'AIzaTestSecret12345678901234',
  providerOrder = 'groq,gemini',
  timeoutMs = 300,
  maxRetries = 1,
  retryBaseMs = 10,
  dbPath = ':memory:',
} = {}) {
  const config = loadConfig({
    PORT: '0',
    ADMIN_API_KEY: 'test-admin-secret',
    DB_PATH: dbPath,
    PROVIDER_ORDER: providerOrder,
    PROVIDER_TIMEOUT_MS: String(timeoutMs),
    PROVIDER_MAX_RETRIES: String(maxRetries),
    PROVIDER_RETRY_BASE_MS: String(retryBaseMs),
    RESERVATION_TTL_SECONDS: '120',
    GROQ_API_KEY: groqKey,
    GROQ_BASE_URL: groqBaseUrl,
    GROQ_DEFAULT_MODEL: 'llama-3.1-8b-instant',
    ROUTER_CHEAP_MODEL: 'llama-3.1-8b-instant',
    ROUTER_CAPABLE_MODEL: 'llama-3.3-70b-versatile',
    GEMINI_API_KEY: geminiKey,
    GEMINI_BASE_URL: geminiBaseUrl,
    GEMINI_DEFAULT_MODEL: 'gemini-2.0-flash',
    ENABLE_MOCK_FALLBACK: 'false',
    DEFAULT_RESERVE_MAX_TOKENS: '100',
  });

  const store = createStore(dbPath, { usdToInr: 84 });
  const logger = createLogger(true); // quiet during tests
  const app = createApp({ config, store, logger });
  const server = http.createServer(app);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    store,
    config,
    close: async () => {
      await new Promise((r) => server.close(r));
      store.close();
    },
  };
}

async function createVirtualKey(baseUrl, { name = 'test-key', budget_usd = 1.0 } = {}) {
  const res = await fetch(`${baseUrl}/admin/keys`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Key': 'test-admin-secret',
    },
    body: JSON.stringify({ name, budget_usd }),
  });
  assert.equal(res.status, 201);
  return res.json();
}

test('health, admin auth, key hashing, and invalid key rejection', async () => {
  const groq = await startHttpServer((_req, res) => jsonResponse(res, 500, { error: { message: 'unused' } }));
  const gw = await setupGateway({ groqBaseUrl: groq.url, geminiKey: '' });

  try {
    // Health
    const health = await fetch(`${gw.baseUrl}/health`).then((r) => r.json());
    assert.equal(health.status, 'ok');
    assert.equal(health.providers.length, 1);
    assert.equal(health.providers[0].name, 'groq');

    // Admin requires key
    const unauthAdmin = await fetch(`${gw.baseUrl}/admin/keys`);
    assert.equal(unauthAdmin.status, 401);

    // Create key and verify raw key is NOT stored in DB
    const created = await createVirtualKey(gw.baseUrl, { name: 'alpha', budget_usd: 0.5 });
    assert.match(created.key, /^gw_[a-f0-9]{40}$/);
    const listed = await fetch(`${gw.baseUrl}/admin/keys`, {
      headers: { 'X-Admin-Key': 'test-admin-secret' },
    }).then((r) => r.json());
    assert.equal(listed.keys.length, 1);
    assert.equal(listed.keys[0].key, undefined);
    assert.equal(listed.keys[0].key_hash, undefined);
    assert.equal(listed.keys[0].key_prefix, created.key.slice(0, 11));

    // Missing / invalid virtual key rejected on proxy endpoint
    const missingKey = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(missingKey.status, 401);

    const badKey = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer gw_invalid',
      },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(badKey.status, 401);

    // Streaming explicitly rejected
    const streamReq = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${created.key}`,
      },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(streamReq.status, 400);
  } finally {
    await gw.close();
    await groq.close();
  }
});

test('proxies request, persists exact usage/cost, and answers spend queries', async () => {
  let receivedAuthHeader = '';
  let receivedBody = null;

  const groq = await startHttpServer(async (req, res) => {
    receivedAuthHeader = req.headers.authorization;
    receivedBody = await readJsonBody(req);
    jsonResponse(res, 200, {
      id: 'chatcmpl_1',
      object: 'chat.completion',
      model: 'llama-3.1-8b-instant',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hello from Groq!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 },
    });
  });

  const gw = await setupGateway({ groqBaseUrl: groq.url, geminiKey: '' });

  try {
    const key = await createVirtualKey(gw.baseUrl, { name: 'demo', budget_usd: 0.1 });

    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key.key}`,
      },
      body: JSON.stringify({
        model: 'llama-3.1-8b-instant',
        messages: [{ role: 'user', content: 'Say hello' }],
        max_tokens: 100,
      }),
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-gateway-provider'), 'groq');
    assert.equal(res.headers.get('x-gateway-model'), 'llama-3.1-8b-instant');
    assert.equal(res.headers.get('x-gateway-fallback'), 'false');

    // Upstream received server-side real key, NEVER caller's virtual key
    assert.equal(receivedAuthHeader, 'Bearer gsk_test_secret_1234567890');
    assert.equal(receivedBody.model, 'llama-3.1-8b-instant');

    const body = await res.json();
    assert.equal(body.choices[0].message.content, 'Hello from Groq!');

    const expectedMicros = calculateCostMicros('llama-3.1-8b-instant', 120, 80);

    // Self-service usage endpoint
    const selfUsage = await fetch(`${gw.baseUrl}/v1/usage`, {
      headers: { Authorization: `Bearer ${key.key}` },
    }).then((r) => r.json());
    assert.equal(selfUsage.totals.total_requests, 1);
    assert.equal(selfUsage.totals.total_tokens, 200);
    assert.equal(selfUsage.totals.spent_micros, expectedMicros);
    assert.equal(selfUsage.totals.reserved_micros, 0);

    // Admin usage lookup rejects raw ?key= in URL (prevents access-log leakage)
    const rawKeyQuery = await fetch(
      `${gw.baseUrl}/admin/usage?key=${encodeURIComponent(key.key)}`,
      { headers: { 'X-Admin-Key': 'test-admin-secret' } }
    );
    assert.equal(rawKeyQuery.status, 400);

    // Admin usage lookup by non-secret key_id succeeds
    const adminUsage = await fetch(`${gw.baseUrl}/admin/usage?key_id=${encodeURIComponent(key.id)}`, {
      headers: { 'X-Admin-Key': 'test-admin-secret' },
    }).then((r) => r.json());
    assert.equal(adminUsage.totals.spent_usd, microsToUsd(expectedMicros));
    assert.equal(adminUsage.by_model.length, 1);
    assert.equal(adminUsage.recent_requests.length, 1);
  } finally {
    await gw.close();
    await groq.close();
  }
});

test('blocks over-budget requests with 402 without calling upstream', async () => {
  let upstreamHits = 0;
  const groq = await startHttpServer((_req, res) => {
    upstreamHits += 1;
    jsonResponse(res, 200, {
      id: 'chatcmpl_1',
      model: 'llama-3.1-8b-instant',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    });
  });

  const gw = await setupGateway({ groqBaseUrl: groq.url, geminiKey: '' });

  try {
    // Budget $0.000001 (1 micro-dollar) — too small for any request
    const key = await createVirtualKey(gw.baseUrl, { name: 'tiny', budget_usd: 0.000001 });

    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key.key}`,
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'This should be blocked before reaching provider.' }],
        max_tokens: 50,
      }),
    });

    assert.equal(res.status, 402);
    assert.equal(upstreamHits, 0);
    const err = await res.json();
    assert.equal(err.error.type, 'budget_exceeded');
  } finally {
    await gw.close();
    await groq.close();
  }
});

test('concurrency: atomic reserve prevents overspending on simultaneous requests', async () => {
  let upstreamHits = 0;
  const groq = await startHttpServer(async (_req, res) => {
    upstreamHits += 1;
    // Introduce delay so all 6 requests are genuinely in flight together
    await new Promise((r) => setTimeout(r, 60));
    jsonResponse(res, 200, {
      id: `chatcmpl_${upstreamHits}`,
      model: 'llama-3.1-8b-instant',
      choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 50, total_tokens: 70 },
    });
  });

  const gw = await setupGateway({ groqBaseUrl: groq.url, geminiKey: '' });

  try {
    const messages = [{ role: 'user', content: 'Concurrent budget test message' }];
    const perReqReserve = estimateWorstCaseCostMicros('llama-3.1-8b-instant', messages, 200);
    // Allow EXACTLY 2 concurrent reservations (2.2x per-request reserve)
    const budgetUsd = microsToUsd(Math.floor(perReqReserve * 2.2));
    const key = await createVirtualKey(gw.baseUrl, { name: 'concurrent', budget_usd: budgetUsd });

    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        fetch(`${gw.baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${key.key}`,
          },
          body: JSON.stringify({ model: 'llama-3.1-8b-instant', messages, max_tokens: 200 }),
        })
      )
    );

    const statuses = responses.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 200, 402, 402, 402, 402]);
    assert.equal(upstreamHits, 2);

    const usage = await fetch(`${gw.baseUrl}/v1/usage`, {
      headers: { Authorization: `Bearer ${key.key}` },
    }).then((r) => r.json());
    assert.equal(usage.totals.reserved_micros, 0);
    assert.equal(usage.totals.succeeded_requests, 2);
  } finally {
    await gw.close();
    await groq.close();
  }
});

test('fallback policy: 500 retries once then falls back; 429 falls back immediately; 400 fails fast', async () => {
  let groqMode = '500';
  let groqHits = 0;
  let geminiHits = 0;
  let lastGeminiModel = '';

  const groq = await startHttpServer((_req, res) => {
    groqHits += 1;
    if (groqMode === '500') {
      return jsonResponse(res, 500, { error: { message: 'Internal boom sk-secret1234567890123456' } });
    }
    if (groqMode === '429') {
      return jsonResponse(res, 429, { error: { message: 'Rate limited' } });
    }
    return jsonResponse(res, 400, { error: { message: 'Bad messages payload' } });
  });

  const gemini = await startHttpServer(async (req, res) => {
    geminiHits += 1;
    const body = await readJsonBody(req);
    lastGeminiModel = body.model;
    jsonResponse(res, 200, {
      id: 'chatcmpl_gem_1',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'Saved by Gemini!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
    });
  });

  const gw = await setupGateway({
    groqBaseUrl: groq.url,
    geminiBaseUrl: gemini.url,
    maxRetries: 1,
    retryBaseMs: 5,
  });

  try {
    const key = await createVirtualKey(gw.baseUrl, { name: 'fallback', budget_usd: 1.0 });

    // Case 1: Primary 500 -> initial + 1 retry (2 hits) -> Gemini fallback succeeds & remaps model
    groqMode = '500';
    groqHits = 0;
    geminiHits = 0;
    const r1 = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({ model: 'llama-3.1-8b-instant', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r1.status, 200);
    assert.equal(groqHits, 2);
    assert.equal(geminiHits, 1);
    assert.equal(lastGeminiModel, 'gemini-2.0-flash');
    assert.equal(r1.headers.get('x-gateway-provider'), 'gemini');
    assert.equal(r1.headers.get('x-gateway-fallback'), 'true');

    // Case 2: Primary 429 -> NO retry (1 hit) -> immediate fallback to Gemini
    groqMode = '429';
    groqHits = 0;
    geminiHits = 0;
    const r2 = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r2.status, 200);
    assert.equal(groqHits, 1);
    assert.equal(geminiHits, 1);
    assert.equal(r2.headers.get('x-gateway-fallback'), 'true');

    // Case 3: Caller 400 -> fail fast (no retry, no fallback), reservation released
    groqMode = '400';
    groqHits = 0;
    geminiHits = 0;
    const r3 = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'bad' }] }),
    });
    assert.equal(r3.status, 400);
    assert.equal(groqHits, 1);
    assert.equal(geminiHits, 0);

    const usage = await fetch(`${gw.baseUrl}/v1/usage`, {
      headers: { Authorization: `Bearer ${key.key}` },
    }).then((r) => r.json());
    assert.equal(usage.totals.reserved_micros, 0);
    assert.equal(usage.totals.failed_requests, 1);
    assert.equal(usage.totals.fallback_requests, 2);
  } finally {
    await gw.close();
    await groq.close();
    await gemini.close();
  }
});

test('all providers timing out returns 504, releases reservation, and logs timeout', async () => {
  const slowHandler = (_req, res) => {
    setTimeout(() => {
      if (!res.writableEnded) jsonResponse(res, 200, {});
    }, 600);
  };
  const groq = await startHttpServer(slowHandler);
  const gemini = await startHttpServer(slowHandler);

  const gw = await setupGateway({
    groqBaseUrl: groq.url,
    geminiBaseUrl: gemini.url,
    timeoutMs: 80,
    maxRetries: 0,
  });

  try {
    const key = await createVirtualKey(gw.baseUrl, { name: 'timeout-key', budget_usd: 1.0 });

    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'wait' }] }),
    });

    assert.equal(res.status, 504);
    const body = await res.json();
    assert.equal(body.error.type, 'all_providers_timed_out');

    const usage = await fetch(`${gw.baseUrl}/v1/usage`, {
      headers: { Authorization: `Bearer ${key.key}` },
    }).then((r) => r.json());
    assert.equal(usage.totals.reserved_micros, 0);
    assert.equal(usage.totals.spent_micros, 0);
    assert.equal(usage.recent_requests[0].status, 'timeout');
  } finally {
    await gw.close();
    await groq.close();
    await gemini.close();
  }
});

test('admin disable/update key and secret redaction', async () => {
  const groq = await startHttpServer((_req, res) => {
    jsonResponse(res, 500, {
      error: { message: 'Upstream exploded with leaked key sk-abcdef1234567890123456' },
    });
  });
  const gw = await setupGateway({ groqBaseUrl: groq.url, geminiKey: '', maxRetries: 0 });

  try {
    const key = await createVirtualKey(gw.baseUrl, { name: 'mutable', budget_usd: 1.0 });

    // Secret in upstream error is redacted
    const failRes = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(failRes.status, 502);
    const failBody = await failRes.text();
    assert.equal(failBody.includes('sk-abcdef1234567890123456'), false);
    const usage = await fetch(`${gw.baseUrl}/v1/usage`, {
      headers: { Authorization: `Bearer ${key.key}` },
    }).then((r) => r.json());
    assert.equal(usage.recent_requests[0].status, 'error');
    assert.equal((usage.recent_requests[0].error_message || '').includes('sk-abcdef'), false);

    // Disable key -> 403
    const patchRes = await fetch(`${gw.baseUrl}/admin/keys/${key.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'test-admin-secret' },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(patchRes.status, 200);
    const disabledAttempt = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(disabledAttempt.status, 403);

    // Delete key -> 401 on subsequent use
    const delRes = await fetch(`${gw.baseUrl}/admin/keys/${key.id}`, {
      method: 'DELETE',
      headers: { 'X-Admin-Key': 'test-admin-secret' },
    });
    assert.equal(delRes.status, 200);
    const deletedAttempt = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(deletedAttempt.status, 401);
  } finally {
    await gw.close();
    await groq.close();
  }
});

test('stale reservation recovery sweeps expired reservations and prevents double-release', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-gw-ttl-'));
  const dbPath = path.join(tmpDir, 'nested', 'gateway.db');

  const groq = await startHttpServer((_req, res) => {
    jsonResponse(res, 200, {
      id: 'chatcmpl_ttl_1',
      model: 'llama-3.1-8b-instant',
      choices: [{ index: 0, message: { role: 'assistant', content: 'recovered!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    });
  });

  const gw = await setupGateway({ groqBaseUrl: groq.url, geminiKey: '', dbPath });
  const inspector = new Database(dbPath);

  try {
    const messages = [{ role: 'user', content: 'TTL recovery check' }];
    const reserveMicros = estimateWorstCaseCostMicros('llama-3.1-8b-instant', messages, 100);
    // Enough for exactly 1 reservation at a time
    const key = await createVirtualKey(gw.baseUrl, {
      name: 'ttl-key',
      budget_usd: microsToUsd(reserveMicros + 5),
    });

    // Simulate a crashed in-flight request that reserved budget and never settled
    const crashed = gw.store.reserveBudget({ keyHash: hashKey(key.key), reserveMicros });
    assert.equal(crashed.ok, true);
    assert.equal(gw.store.getKeyById(key.id).reserved_micros, reserveMicros);

    // Key is blocked while the reservation is active
    const blocked = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({ model: 'llama-3.1-8b-instant', messages, max_tokens: 100 }),
    });
    assert.equal(blocked.status, 402);

    // Backdate the reservation past the 120s TTL
    inspector
      .prepare('UPDATE reservations SET created_at = ? WHERE id = ?')
      .run(Date.now() - 180_000, crashed.reservation_id);

    const swept = gw.store.sweepStaleReservations(120);
    assert.equal(swept.released_count, 1);
    assert.equal(swept.released_micros, reserveMicros);
    assert.equal(gw.store.getKeyById(key.id).reserved_micros, 0);

    // Key can spend again after sweep
    const recovered = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({ model: 'llama-3.1-8b-instant', messages, max_tokens: 100 }),
    });
    assert.equal(recovered.status, 200);
    assert.equal(gw.store.getKeyById(key.id).reserved_micros, 0);

    // Normal settle deleted its reservation row -> sweeping with TTL=0 must release nothing
    const noDoubleSweep = gw.store.sweepStaleReservations(0);
    assert.equal(noDoubleSweep.released_count, 0);
    assert.equal(noDoubleSweep.released_micros, 0);

    // Late settle of the already-swept reservation must NOT double-subtract a fresh active reservation
    const key2 = await createVirtualKey(gw.baseUrl, { name: 'no-double-release', budget_usd: 1.0 });
    const active = gw.store.reserveBudget({ keyHash: hashKey(key2.key), reserveMicros: 500 });
    const toExpire = gw.store.reserveBudget({ keyHash: hashKey(key2.key), reserveMicros: 300 });
    inspector
      .prepare('UPDATE reservations SET created_at = ? WHERE id = ?')
      .run(Date.now() - 180_000, toExpire.reservation_id);
    const swept2 = gw.store.sweepStaleReservations(120);
    assert.equal(swept2.released_count, 1);
    assert.equal(gw.store.getKeyById(key2.id).reserved_micros, 500);

    // Simulate late settlement arriving after sweep already released `toExpire`
    gw.store.settleSuccess({
      keyId: key2.id,
      reservationId: toExpire.reservation_id,
      reserveMicros: 300,
      actualMicros: 120,
      logEntry: {
        request_id: 'req_late_after_sweep',
        key_id: key2.id,
        key_prefix: key2.key_prefix,
        provider: 'groq',
        model: 'llama-3.1-8b-instant',
        prompt_tokens: 10,
        completion_tokens: 10,
        total_tokens: 20,
        latency_ms: 50,
        status: 'ok',
        fallback_used: 0,
        error_message: null,
      },
    });
    // The other active reservation (500) must remain intact, while actual spend (120) is still recorded
    assert.equal(gw.store.getKeyById(key2.id).reserved_micros, 500);
    assert.equal(gw.store.getKeyById(key2.id).spent_micros, 120);
    assert.ok(active.reservation_id);
  } finally {
    inspector.close();
    await gw.close();
    await groq.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('router: routes auto requests by rules, skips explicit models, tracks savings, and reserves routed price', async () => {
  // Pure unit checks for remaining rules (>6 messages, long system prompt, keyword)
  const manyMsgs = Array.from({ length: 7 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: 'ok',
  }));
  assert.equal(route({ messages: manyMsgs }).model, 'openai/gpt-oss-120b');
  assert.equal(
    route({ messages: [{ role: 'system', content: 's'.repeat(501) }, { role: 'user', content: 'hi' }] }).model,
    'openai/gpt-oss-120b'
  );
  assert.equal(
    route({ messages: [{ role: 'user', content: 'Please analyze this carefully' }] }).model,
    'openai/gpt-oss-120b'
  );
  assert.equal(
    route({ messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 }).model,
    'openai/gpt-oss-20b'
  );

  const seenModels = [];
  const groq = await startHttpServer(async (req, res) => {
    const body = await readJsonBody(req);
    seenModels.push(body.model);
    jsonResponse(res, 200, {
      id: `chatcmpl_router_${seenModels.length}`,
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    });
  });

  const gw = await setupGateway({ groqBaseUrl: groq.url, geminiKey: '' });

  try {
    const key = await createVirtualKey(gw.baseUrl, { name: 'router-key', budget_usd: 1.0 });

    // 1. auto + short prompt -> cheap model
    const rCheap = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({
        model: 'auto',
        messages: [{ role: 'user', content: 'Say hi.' }],
        max_tokens: 50,
      }),
    });
    assert.equal(rCheap.status, 200);
    assert.equal(seenModels.at(-1), 'llama-3.1-8b-instant');
    assert.equal(rCheap.headers.get('x-gateway-routed-model'), 'llama-3.1-8b-instant');
    assert.equal(rCheap.headers.get('x-gateway-route-reason'), 'short simple prompt');

    // 2. auto + long prompt (>1500 chars) -> capable model
    const rLong = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({
        model: 'auto',
        messages: [{ role: 'user', content: 'a'.repeat(1600) }],
        max_tokens: 50,
      }),
    });
    assert.equal(rLong.status, 200);
    assert.equal(seenModels.at(-1), 'llama-3.3-70b-versatile');
    assert.equal(rLong.headers.get('x-gateway-routed-model'), 'llama-3.3-70b-versatile');

    // 3. auto + code fence -> capable model
    const rCode = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({
        model: 'auto',
        messages: [{ role: 'user', content: 'Fix:\n```\nconst x = 1\n```' }],
        max_tokens: 50,
      }),
    });
    assert.equal(rCode.status, 200);
    assert.equal(seenModels.at(-1), 'llama-3.3-70b-versatile');

    // 4. auto + high max_tokens (>300) -> capable model
    const rMaxTok = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({
        model: 'auto',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 500,
      }),
    });
    assert.equal(rMaxTok.status, 200);
    assert.equal(seenModels.at(-1), 'llama-3.3-70b-versatile');

    // 5. Explicit model -> NOT routed, unchanged behavior
    const rExplicit = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({
        model: 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 50,
      }),
    });
    assert.equal(rExplicit.status, 200);
    assert.equal(seenModels.at(-1), 'llama-3.3-70b-versatile');
    assert.equal(rExplicit.headers.get('x-gateway-routed-model'), null);
    assert.equal(rExplicit.headers.get('x-gateway-route-reason'), null);

    // 6. Usage endpoint reports routed counts and counterfactual savings > 0
    const usage = await fetch(`${gw.baseUrl}/admin/usage?key_id=${encodeURIComponent(key.id)}`, {
      headers: { 'X-Admin-Key': 'test-admin-secret' },
    }).then((r) => r.json());
    assert.equal(usage.totals.routed_requests, 4);
    assert.equal(usage.totals.cheap_count, 1);
    assert.equal(usage.totals.capable_count, 3);
    const expectedSaving =
      calculateCostMicros('llama-3.3-70b-versatile', 100, 50) -
      calculateCostMicros('llama-3.1-8b-instant', 100, 50);
    assert.equal(usage.totals.estimated_savings_micros, expectedSaving);
    assert.ok(usage.totals.estimated_savings_micros > 0);
    assert.ok(usage.totals.estimated_savings_usd > 0);
    assert.ok(usage.totals.estimated_savings_inr > 0);

    // 7. Budget reservation uses the routed model's price:
    // Fund a key for the cheap model estimate only (below the capable model estimate).
    const simpleMsgs = [{ role: 'user', content: 'Hi' }];
    const cheapReserve = estimateWorstCaseCostMicros('llama-3.1-8b-instant', simpleMsgs, 50);
    const capableReserve = estimateWorstCaseCostMicros('llama-3.3-70b-versatile', simpleMsgs, 50);
    assert.ok(capableReserve > cheapReserve);

    const tightKey = await createVirtualKey(gw.baseUrl, {
      name: 'tight-router-key',
      budget_usd: microsToUsd(cheapReserve + 2),
    });

    // Capable-routed auto request (keyword "debug") exceeds tight budget -> blocked 402 without calling upstream
    const hitsBefore = seenModels.length;
    const blockedCapable = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tightKey.key}` },
      body: JSON.stringify({
        model: 'auto',
        messages: [{ role: 'user', content: 'Debug this issue' }],
        max_tokens: 50,
      }),
    });
    assert.equal(blockedCapable.status, 402);
    assert.equal(seenModels.length, hitsBefore);

    // Cheap-routed auto request fits the same tight budget -> succeeds 200
    const allowedCheap = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tightKey.key}` },
      body: JSON.stringify({
        model: 'auto',
        messages: simpleMsgs,
        max_tokens: 50,
      }),
    });
    assert.equal(allowedCheap.status, 200);
    assert.equal(seenModels.at(-1), 'llama-3.1-8b-instant');
  } finally {
    await gw.close();
    await groq.close();
  }
});

test('aborts stalled response body after 200 headers, falls back, and releases reservation', async () => {
  let groqHits = 0;
  let geminiHits = 0;
  const groq = await startHttpServer((_req, res) => {
    groqHits += 1;
    // Send 200 headers and partial JSON body, then stall without ending the response.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"id":"stalled"');
    const hold = setTimeout(() => {
      if (!res.writableEnded) res.end();
    }, 800);
    res.on('close', () => clearTimeout(hold));
  });

  const gemini = await startHttpServer((_req, res) => {
    geminiHits += 1;
    jsonResponse(res, 200, {
      id: 'chatcmpl_body_fallback',
      model: 'gemini-2.0-flash',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Recovered!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    });
  });

  const gw = await setupGateway({
    groqBaseUrl: groq.url,
    geminiBaseUrl: gemini.url,
    timeoutMs: 80,
    maxRetries: 0,
  });

  try {
    const key = await createVirtualKey(gw.baseUrl, { name: 'stalled-body', budget_usd: 1.0 });

    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }], max_tokens: 50 }),
    });

    assert.equal(res.status, 200);
    assert.equal(groqHits, 1);
    assert.equal(geminiHits, 1);
    assert.equal(res.headers.get('x-gateway-provider'), 'gemini');
    assert.equal(res.headers.get('x-gateway-fallback'), 'true');

    const usage = await fetch(`${gw.baseUrl}/admin/usage?key_id=${encodeURIComponent(key.id)}`, {
      headers: { 'X-Admin-Key': 'test-admin-secret' },
    }).then((r) => r.json());
    assert.equal(usage.totals.reserved_micros, 0);
    assert.equal(usage.totals.fallback_requests, 1);
  } finally {
    await gw.close();
    await groq.close();
    await gemini.close();
  }
});

test('routed request served via fallback does not record negative or fake savings', async () => {
  const groq = await startHttpServer((_req, res) => {
    jsonResponse(res, 429, { error: { message: 'Rate limited' } });
  });
  const gemini = await startHttpServer((_req, res) => {
    jsonResponse(res, 200, {
      id: 'chatcmpl_gem_fb',
      model: 'gemini-2.5-flash', // Much pricier than capable Groq model — would go negative without guard
      choices: [{ index: 0, message: { role: 'assistant', content: 'fallback ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 },
    });
  });

  const gw = await setupGateway({
    groqBaseUrl: groq.url,
    geminiBaseUrl: gemini.url,
    maxRetries: 0,
  });

  try {
    const key = await createVirtualKey(gw.baseUrl, { name: 'fb-savings', budget_usd: 1.0 });

    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }], max_tokens: 50 }),
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-gateway-fallback'), 'true');

    const usage = await fetch(`${gw.baseUrl}/admin/usage?key_id=${encodeURIComponent(key.id)}`, {
      headers: { 'X-Admin-Key': 'test-admin-secret' },
    }).then((r) => r.json());
    assert.equal(usage.totals.routed_requests, 1);
    assert.equal(usage.totals.estimated_savings_micros, 0);
    assert.equal(usage.recent_requests[0].baseline_cost_micros, null);
  } finally {
    await gw.close();
    await groq.close();
    await gemini.close();
  }
});

import express from 'express';
import {
  generateRequestId,
  generateVirtualKey,
  hashKey,
  timingSafeEqualStr,
} from './crypto.js';
import {
  calculateCostMicros,
  estimateWorstCaseCostMicros,
  microsToUsd,
  usdToMicros,
} from './pricing.js';
import {
  executeWithFallback,
  getActiveProviders,
  resolveModelForProvider,
} from './providers.js';
import { route } from './router.js';

function extractBearerToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const alt = req.headers['x-api-key'];
  if (typeof alt === 'string' && alt.trim()) {
    return alt.trim();
  }
  return '';
}

function validateChatPayload(body, config) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Request body must be a JSON object.' };
  }
  if (body.stream === true) {
    return {
      error:
        'Streaming (stream: true) is not supported by this gateway. Omit stream or set stream: false.',
    };
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { error: '"messages" must be a non-empty array.' };
  }
  const allowedRoles = new Set(['system', 'user', 'assistant', 'tool']);
  for (const msg of body.messages) {
    if (!msg || typeof msg !== 'object') {
      return { error: 'Each message must be an object with "role" and "content".' };
    }
    if (!allowedRoles.has(msg.role)) {
      return { error: `Invalid message role "${msg.role}".` };
    }
    const validContent =
      typeof msg.content === 'string' ||
      (Array.isArray(msg.content) && msg.content.length > 0);
    if (!validContent) {
      return { error: 'Each message must include non-empty string or array "content".' };
    }
  }

  let maxTokens = config.defaultReserveMaxTokens;
  if (body.max_tokens !== undefined) {
    if (
      typeof body.max_tokens !== 'number' ||
      !Number.isInteger(body.max_tokens) ||
      body.max_tokens < 1 ||
      body.max_tokens > config.maxAllowedTokens
    ) {
      return {
        error: `"max_tokens" must be an integer between 1 and ${config.maxAllowedTokens}.`,
      };
    }
    maxTokens = body.max_tokens;
  }

  let temperature;
  if (body.temperature !== undefined) {
    if (typeof body.temperature !== 'number' || body.temperature < 0 || body.temperature > 2) {
      return { error: '"temperature" must be a number between 0 and 2.' };
    }
    temperature = body.temperature;
  }

  const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'auto';

  return {
    payload: {
      model,
      messages: body.messages,
      max_tokens: maxTokens,
      ...(temperature !== undefined ? { temperature } : {}),
    },
  };
}

export function createApp({ config, store, logger }) {
  const app = express();
  app.disable('x-powered-by');

  // Attach request ID + basic structured access log (never logs keys or prompts).
  app.use((req, res, next) => {
    const reqId = generateRequestId();
    const start = Date.now();
    req.requestId = reqId;
    res.setHeader('X-Request-Id', reqId);

    res.on('finish', () => {
      logger.info('http_request', {
        request_id: reqId,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        latency_ms: Date.now() - start,
      });
    });
    next();
  });

  app.use(express.json({ limit: config.maxRequestBodyBytes }));

  // Malformed JSON error handler
  app.use((err, req, res, next) => {
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({
        error: { message: 'Invalid JSON request body.', type: 'invalid_request_error' },
      });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({
        error: { message: 'Request body too large.', type: 'invalid_request_error' },
      });
    }
    return next(err);
  });

  function requireAdmin(req, res, next) {
    if (!config.adminApiKey) {
      return res.status(503).json({
        error: {
          message: 'Admin endpoints are disabled because ADMIN_API_KEY is not configured.',
          type: 'configuration_error',
        },
      });
    }
    const provided =
      (typeof req.headers['x-admin-key'] === 'string' && req.headers['x-admin-key'].trim()) ||
      extractBearerToken(req);

    if (!timingSafeEqualStr(provided, config.adminApiKey)) {
      return res.status(401).json({
        error: { message: 'Unauthorized: invalid admin key.', type: 'authentication_error' },
      });
    }
    return next();
  }

  // ---- Public / Ops ----
  app.get('/', (_req, res) => {
    res.json({
      service: 'minimal-llm-gateway',
      status: 'ok',
      endpoints: {
        health: 'GET /health',
        chat_completions: 'POST /v1/chat/completions (Authorization: Bearer gw_...)',
        self_usage: 'GET /v1/usage (Authorization: Bearer gw_...)',
        admin: '/admin/keys, /admin/usage?key_id=<id> (X-Admin-Key)',
      },
    });
  });

  app.get('/health', (_req, res) => {
    try {
      store.ping();
      const activeProviders = getActiveProviders(config).map((p) => ({
        name: p.name,
        default_model: p.defaultModel,
      }));
      res.json({
        status: 'ok',
        uptime_seconds: Math.floor(process.uptime()),
        providers: activeProviders,
      });
    } catch {
      res.status(503).json({ status: 'error', message: 'Database unavailable' });
    }
  });

  // ---- Admin API (virtual key management & usage lookup) ----
  app.post('/admin/keys', requireAdmin, (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name) {
      return res.status(400).json({
        error: { message: '"name" is required.', type: 'invalid_request_error' },
      });
    }

    const budgetMicros = usdToMicros(req.body?.budget_usd);
    if (budgetMicros === null) {
      return res.status(400).json({
        error: {
          message: '"budget_usd" must be a non-negative number.',
          type: 'invalid_request_error',
        },
      });
    }

    const { rawKey, keyPrefix, keyHash } = generateVirtualKey();
    const record = store.createKey({ name, keyPrefix, keyHash, budgetMicros });

    logger.info('virtual_key_created', {
      request_id: req.requestId,
      key_id: record.id,
      key_prefix: record.key_prefix,
      budget_usd: record.budget_usd,
    });

    // Return plaintext key ONCE at creation time — only its SHA-256 hash is persisted.
    return res.status(201).json({
      key: rawKey,
      warning: 'Store this key securely now. It will not be shown again.',
      ...record,
    });
  });

  app.get('/admin/keys', requireAdmin, (_req, res) => {
    return res.json({ keys: store.listKeys() });
  });

  app.patch('/admin/keys/:id', requireAdmin, (req, res) => {
    const patch = {};
    if (req.body?.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name) {
        return res.status(400).json({
          error: { message: '"name" cannot be empty.', type: 'invalid_request_error' },
        });
      }
      patch.name = name;
    }
    if (req.body?.budget_usd !== undefined) {
      const budgetMicros = usdToMicros(req.body.budget_usd);
      if (budgetMicros === null) {
        return res.status(400).json({
          error: {
            message: '"budget_usd" must be a non-negative number.',
            type: 'invalid_request_error',
          },
        });
      }
      patch.budgetMicros = budgetMicros;
    }
    if (req.body?.active !== undefined) {
      if (typeof req.body.active !== 'boolean') {
        return res.status(400).json({
          error: { message: '"active" must be a boolean.', type: 'invalid_request_error' },
        });
      }
      patch.active = req.body.active;
    }

    const updated = store.updateKey(req.params.id, patch);
    if (!updated) {
      return res.status(404).json({
        error: { message: 'Virtual key not found.', type: 'not_found_error' },
      });
    }
    return res.json(updated);
  });

  app.delete('/admin/keys/:id', requireAdmin, (req, res) => {
    const deleted = store.deleteKey(req.params.id);
    if (!deleted) {
      return res.status(404).json({
        error: { message: 'Virtual key not found.', type: 'not_found_error' },
      });
    }
    return res.json({ deleted: true, id: req.params.id });
  });

  app.get('/admin/usage', requireAdmin, (req, res) => {
    if (req.query.key !== undefined) {
      return res.status(400).json({
        error: {
          message:
            'Query parameter "key" is not allowed because raw keys leak into access logs. Use ?key_id=<id> instead.',
          type: 'invalid_request_error',
        },
      });
    }

    const keyIdParam = typeof req.query.key_id === 'string' ? req.query.key_id.trim() : '';
    const limit = req.query.limit;

    if (!keyIdParam) {
      return res.status(400).json({
        error: {
          message: 'Provide ?key_id=<id>.',
          type: 'invalid_request_error',
        },
      });
    }

    const usage = store.getUsageForKey(keyIdParam, { limit });
    if (!usage) {
      return res.status(404).json({
        error: { message: 'Virtual key not found.', type: 'not_found_error' },
      });
    }
    return res.json(usage);
  });

  // ---- Caller self-service usage endpoint (authenticated by virtual key) ----
  app.get('/v1/usage', (req, res) => {
    const rawKey = extractBearerToken(req);
    if (!rawKey) {
      return res.status(401).json({
        error: { message: 'Missing virtual API key.', type: 'authentication_error' },
      });
    }
    const key = store.getKeyByHash(hashKey(rawKey));
    if (!key) {
      return res.status(401).json({
        error: { message: 'Invalid virtual API key.', type: 'authentication_error' },
      });
    }
    return res.json(store.getUsageForKey(key.id, { limit: req.query.limit }));
  });

  // ---- Core Gateway Proxy: POST /v1/chat/completions ----
  app.post('/v1/chat/completions', async (req, res) => {
    const startMs = Date.now();
    const rawKey = extractBearerToken(req);
    if (!rawKey) {
      return res.status(401).json({
        error: {
          message: 'Missing virtual API key. Pass Authorization: Bearer gw_...',
          type: 'authentication_error',
        },
      });
    }

    const validated = validateChatPayload(req.body, config);
    if (validated.error) {
      // Still verify caller key before returning detailed validation info? Returning 400 after auth check is cleaner.
      const existing = store.getKeyByHash(hashKey(rawKey));
      if (!existing) {
        return res.status(401).json({
          error: { message: 'Invalid virtual API key.', type: 'authentication_error' },
        });
      }
      return res.status(400).json({
        error: { message: validated.error, type: 'invalid_request_error' },
      });
    }

    const activeProviders = getActiveProviders(config);
    if (activeProviders.length === 0) {
      return res.status(503).json({
        error: {
          message: 'No LLM providers are configured on this gateway.',
          type: 'configuration_error',
        },
      });
    }

    const requestedModel = validated.payload.model;
    let payload = validated.payload;
    let routedModel = null;
    let routeReason = null;

    // Route BEFORE budget reservation so the estimate uses the routed model's price.
    if (requestedModel === 'auto') {
      const decision = route(payload, config.router);
      routedModel = decision.model;
      routeReason = decision.reason;
      payload = { ...payload, model: routedModel };
    }

    // Reserve worst-case cost across eligible providers so a fallback to a pricier
    // model cannot silently push the key past its budget.
    const reserveMicros = Math.max(
      ...activeProviders.map((provider) => {
        const model = resolveModelForProvider(provider.name, payload.model, provider.defaultModel);
        return estimateWorstCaseCostMicros(model, payload.messages, payload.max_tokens);
      })
    );

    // Phase 1: Atomic auth + budget check + reservation (SQLite BEGIN IMMEDIATE).
    const keyHash = hashKey(rawKey);
    const reservation = store.reserveBudget({ keyHash, reserveMicros });

    if (!reservation.ok) {
      if (reservation.reason === 'invalid_key') {
        return res.status(401).json({
          error: { message: 'Invalid virtual API key.', type: 'authentication_error' },
        });
      }
      if (reservation.reason === 'inactive_key') {
        return res.status(403).json({
          error: { message: 'This virtual API key has been disabled.', type: 'permission_error' },
        });
      }
      return res.status(402).json({
        error: {
          message: 'Budget exceeded for this virtual API key.',
          type: 'budget_exceeded',
          budget_usd: reservation.key.budget_usd,
          spent_usd: reservation.key.spent_usd,
          reserved_usd: reservation.key.reserved_usd,
          remaining_usd: microsToUsd(reservation.available_micros),
          estimated_request_usd: microsToUsd(reservation.required_micros),
        },
      });
    }

    const keyRecord = reservation.key;

    // Phase 2: Call upstream provider chain with retry + fallback.
    try {
      const result = await executeWithFallback({
        providers: activeProviders,
        payload,
        timeoutMs: config.providerTimeoutMs,
        maxRetries: config.providerMaxRetries,
        retryBaseMs: config.providerRetryBaseMs,
        logger,
        requestId: req.requestId,
      });

      const latencyMs = Date.now() - startMs;
      const promptTokens = result.body.usage.prompt_tokens;
      const completionTokens = result.body.usage.completion_tokens;
      const totalTokens = result.body.usage.total_tokens;
      const actualMicros = calculateCostMicros(result.model, promptTokens, completionTokens);
      const baselineCostMicros =
        routeReason && !result.fallbackUsed && result.provider !== 'mock'
          ? calculateCostMicros(config.router.capableModel, promptTokens, completionTokens)
          : null;

      // Phase 3a: Atomic settlement — release reservation, charge actual cost, log synchronously.
      store.settleSuccess({
        keyId: keyRecord.id,
        reservationId: reservation.reservation_id,
        reserveMicros,
        actualMicros,
        logEntry: {
          request_id: req.requestId,
          key_id: keyRecord.id,
          key_prefix: keyRecord.key_prefix,
          provider: result.provider,
          model: result.model,
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: totalTokens,
          latency_ms: latencyMs,
          status: 'ok',
          fallback_used: result.fallbackUsed ? 1 : 0,
          error_message: null,
          requested_model: requestedModel,
          route_reason: routeReason,
          baseline_cost_micros: baselineCostMicros,
        },
      });

      res.setHeader('X-Gateway-Provider', result.provider);
      res.setHeader('X-Gateway-Model', result.model);
      res.setHeader('X-Gateway-Fallback', String(result.fallbackUsed));
      res.setHeader('X-Gateway-Cost-Usd', String(microsToUsd(actualMicros)));
      if (routeReason) {
        res.setHeader('X-Gateway-Routed-Model', routedModel);
        res.setHeader('X-Gateway-Route-Reason', routeReason);
      }

      return res.status(200).json(result.body);
    } catch (err) {
      const latencyMs = Date.now() - startMs;
      const safeError = logger.sanitizeString(err?.message || 'Gateway upstream failure');

      // Phase 3b: Release reservation immediately and record failed request at zero cost.
      store.settleFailure({
        keyId: keyRecord.id,
        reservationId: reservation.reservation_id,
        reserveMicros,
        logEntry: {
          request_id: req.requestId,
          key_id: keyRecord.id,
          key_prefix: keyRecord.key_prefix,
          provider: err?.provider || null,
          model: payload.model,
          latency_ms: latencyMs,
          status: err?.isTimeout ? 'timeout' : 'error',
          fallback_used: Array.isArray(err?.attempts) && err.attempts.length > 1 ? 1 : 0,
          error_message: safeError,
          requested_model: requestedModel,
          route_reason: routeReason,
        },
      });

      const statusCode = err?.status && err.status >= 400 && err.status < 600 ? err.status : 502;
      return res.status(statusCode).json({
        error: {
          message: safeError,
          type: err?.code || 'provider_error',
          request_id: req.requestId,
        },
      });
    }
  });

  // 404 fallback
  app.use((_req, res) => {
    res.status(404).json({ error: { message: 'Route not found.', type: 'not_found_error' } });
  });

  // Last-resort error handler (never expose stack traces or secrets)
  app.use((err, req, res, _next) => {
    logger.error('unhandled_error', {
      request_id: req.requestId,
      error: err?.message || 'Unknown error',
    });
    res.status(500).json({
      error: { message: 'Internal server error.', type: 'internal_error' },
    });
  });

  return app;
}

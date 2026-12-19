import { estimatePromptTokens } from './pricing.js';

const MODEL_OWNER_PREFIXES = [
  { prefix: 'openai/', provider: 'groq' },
  { prefix: 'qwen/', provider: 'groq' },
  { prefix: 'llama-', provider: 'groq' },
  { prefix: 'mixtral-', provider: 'groq' },
  { prefix: 'gemma2-', provider: 'groq' },
  { prefix: 'gemini-', provider: 'gemini' },
  { prefix: 'gpt-', provider: 'openai' },
  { prefix: 'o1-', provider: 'openai' },
  { prefix: 'o3-', provider: 'openai' },
  { prefix: 'mock-', provider: 'mock' },
];

export function resolveModelForProvider(providerName, requestedModel, defaultModel) {
  if (!requestedModel || requestedModel === 'auto') return defaultModel;
  const lower = requestedModel.toLowerCase();
  const owner = MODEL_OWNER_PREFIXES.find((entry) => lower.startsWith(entry.prefix));
  // If the requested model belongs to a different provider (e.g., falling back from
  // Groq's llama-* to Gemini), swap cleanly to the target provider's default model.
  if (owner && owner.provider !== providerName) {
    return defaultModel;
  }
  // If owner is unknown on a fallback provider, still allow explicit custom model on primary.
  return requestedModel;
}

/**
 * Determine which providers are active and eligible to serve requests.
 * Mock provider is excluded unless explicitly listed in PROVIDER_ORDER or ENABLE_MOCK_FALLBACK=true.
 */
export function getActiveProviders(config) {
  const ordered = [];
  const seen = new Set();

  for (const name of config.providerOrder) {
    if (seen.has(name)) continue;
    const provider = config.providers[name];
    if (!provider) continue;
    if (name === 'mock') {
      seen.add(name);
      ordered.push(provider);
      continue;
    }
    if (provider.apiKey) {
      seen.add(name);
      ordered.push(provider);
    }
  }

  if (config.enableMockFallback && !seen.has('mock') && config.providers.mock) {
    ordered.push(config.providers.mock);
  }

  return ordered;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeBackoffMs(baseMs, attempt) {
  // Exponential backoff with small random jitter to avoid thundering herds.
  const jitter = Math.floor(Math.random() * 100);
  return baseMs * 2 ** attempt + jitter;
}

function extractTextFromMessageContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join(' ');
  }
  return '';
}

function extractSafeErrorMessage(status, data, fallbackText) {
  const upstreamMsg = data?.error?.message || data?.message;
  if (typeof upstreamMsg === 'string' && upstreamMsg.trim()) {
    return upstreamMsg.trim().slice(0, 240);
  }
  return fallbackText || `Provider returned HTTP ${status}`;
}

export class ProviderError extends Error {
  constructor(message, { provider, status = 502, code = 'provider_error', retryable = false, fallbackable = true, isTimeout = false } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.provider = provider;
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.fallbackable = fallbackable;
    this.isTimeout = isTimeout;
  }
}

async function callMockProvider({ provider, model, payload }) {
  const lastUser = [...payload.messages].reverse().find((m) => m.role === 'user');
  const promptText = extractTextFromMessageContent(lastUser?.content || payload.messages[0]?.content || '');
  const reply = `[mock:${model}] Received ${payload.messages.length} message(s): ${promptText.slice(0, 120)}`;

  const promptTokens = estimatePromptTokens(payload.messages);
  const completionTokens = Math.max(1, Math.ceil(reply.length / 4));

  return {
    provider: provider.name,
    model,
    body: {
      id: `chatcmpl_mock_${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: reply },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    },
  };
}

async function callOpenAiCompatible({ provider, model, payload, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const requestBody = {
    model,
    messages: payload.messages,
    ...(payload.temperature !== undefined ? { temperature: payload.temperature } : {}),
    ...(payload.max_tokens !== undefined ? { max_tokens: payload.max_tokens } : {}),
  };

  let res;
  let data = null;
  try {
    try {
      res = await fetch(`${provider.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${provider.apiKey}`,
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new ProviderError(`Provider "${provider.name}" timed out after ${timeoutMs}ms`, {
          provider: provider.name,
          status: 504,
          code: 'provider_timeout',
          retryable: true,
          fallbackable: true,
          isTimeout: true,
        });
      }
      throw new ProviderError(`Network error calling provider "${provider.name}"`, {
        provider: provider.name,
        status: 502,
        code: 'provider_network_error',
        retryable: true,
        fallbackable: true,
      });
    }

    try {
      data = await res.json();
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        throw new ProviderError(`Provider "${provider.name}" timed out after ${timeoutMs}ms`, {
          provider: provider.name,
          status: 504,
          code: 'provider_timeout',
          retryable: true,
          fallbackable: true,
          isTimeout: true,
        });
      }
      data = null;
    }
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const safeMsg = extractSafeErrorMessage(res.status, data);

    // Caller sent invalid payload — fail fast; retrying or falling back won't help.
    if (res.status === 400 || res.status === 422) {
      throw new ProviderError(safeMsg, {
        provider: provider.name,
        status: 400,
        code: 'invalid_request_error',
        retryable: false,
        fallbackable: false,
      });
    }

    // Misconfigured server-side provider key — skip retry, fall back to another provider.
    if (res.status === 401 || res.status === 403) {
      throw new ProviderError(`Authentication failed for provider "${provider.name}"`, {
        provider: provider.name,
        status: 502,
        code: 'provider_auth_error',
        retryable: false,
        fallbackable: true,
      });
    }

    // Rate limited — skip retry for lower tail latency, fall back immediately.
    if (res.status === 429) {
      throw new ProviderError(`Provider "${provider.name}" rate limited (429)`, {
        provider: provider.name,
        status: 502,
        code: 'provider_rate_limited',
        retryable: false,
        fallbackable: true,
      });
    }

    // 5xx or unexpected error — retry briefly, then fall back.
    throw new ProviderError(safeMsg, {
      provider: provider.name,
      status: res.status === 504 ? 504 : 502,
      code: 'provider_upstream_error',
      retryable: res.status >= 500,
      fallbackable: true,
      isTimeout: res.status === 504,
    });
  }

  if (!data || !Array.isArray(data.choices) || data.choices.length === 0) {
    throw new ProviderError(`Provider "${provider.name}" returned an empty/invalid response`, {
      provider: provider.name,
      status: 502,
      code: 'provider_bad_response',
      retryable: false,
      fallbackable: true,
    });
  }

  // Ensure usage object is always present so billing cannot silently become zero.
  const assistantText = extractTextFromMessageContent(data.choices[0]?.message?.content || '');
  const promptTokens =
    Number.isFinite(data.usage?.prompt_tokens) && data.usage.prompt_tokens >= 0
      ? data.usage.prompt_tokens
      : estimatePromptTokens(payload.messages);
  const completionTokens =
    Number.isFinite(data.usage?.completion_tokens) && data.usage.completion_tokens >= 0
      ? data.usage.completion_tokens
      : Math.max(0, Math.ceil(assistantText.length / 4));

  const actualModel = typeof data.model === 'string' && data.model.trim() ? data.model.trim() : model;

  return {
    provider: provider.name,
    model: actualModel,
    body: {
      ...data,
      model: actualModel,
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    },
  };
}

/**
 * Execute a chat completion across ordered providers using the retry + fallback policy:
 *  - 400 / 422: fail fast (no retry, no fallback)
 *  - 401 / 403 / 429: immediate fallback to next provider (no retry on same provider)
 *  - 5xx / timeout / network error: retry up to `providerMaxRetries`, then fall back
 */
export async function executeWithFallback({
  providers,
  payload,
  timeoutMs,
  maxRetries,
  retryBaseMs,
  logger,
  requestId,
}) {
  const attempts = [];

  for (let i = 0; i < providers.length; i += 1) {
    const provider = providers[i];
    const targetModel = resolveModelForProvider(
      provider.name,
      payload.model,
      provider.defaultModel
    );

    const maxAttempts = provider.name === 'mock' ? 1 : 1 + maxRetries;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const result =
          provider.name === 'mock'
            ? await callMockProvider({ provider, model: targetModel, payload })
            : await callOpenAiCompatible({
                provider,
                model: targetModel,
                payload,
                timeoutMs,
              });

        return {
          ...result,
          fallbackUsed: i > 0,
          attempts: [...attempts, { provider: provider.name, model: targetModel, ok: true }],
        };
      } catch (err) {
        const pErr =
          err instanceof ProviderError
            ? err
            : new ProviderError(logger.sanitizeString(err?.message || 'Unexpected provider error'), {
                provider: provider.name,
                status: 502,
                retryable: false,
                fallbackable: true,
              });

        attempts.push({
          provider: provider.name,
          model: targetModel,
          ok: false,
          code: pErr.code,
          status: pErr.status,
          error: logger.sanitizeString(pErr.message),
          isTimeout: pErr.isTimeout,
        });

        logger.warn('provider_attempt_failed', {
          request_id: requestId,
          provider: provider.name,
          model: targetModel,
          attempt: attempt + 1,
          code: pErr.code,
          status: pErr.status,
          retryable: pErr.retryable,
          fallbackable: pErr.fallbackable,
          error: pErr.message,
        });

        if (!pErr.fallbackable) {
          throw Object.assign(pErr, { attempts });
        }

        const hasRetryLeft = pErr.retryable && attempt + 1 < maxAttempts;
        if (hasRetryLeft) {
          await sleep(computeBackoffMs(retryBaseMs, attempt));
          continue;
        }
        break; // Move on to next fallback provider.
      }
    }
  }

  const allTimeouts = attempts.length > 0 && attempts.every((a) => a.isTimeout);
  const summaryErr = new ProviderError(
    allTimeouts
      ? 'All configured LLM providers timed out'
      : 'All configured LLM providers failed',
    {
      provider: 'gateway',
      status: allTimeouts ? 504 : 502,
      code: allTimeouts ? 'all_providers_timed_out' : 'all_providers_failed',
      retryable: false,
      fallbackable: false,
      isTimeout: allTimeouts,
    }
  );
  throw Object.assign(summaryErr, { attempts });
}

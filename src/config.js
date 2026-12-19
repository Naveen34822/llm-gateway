import 'dotenv/config';

function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid numeric env var ${name}: "${raw}"`);
  }
  return parsed;
}

function parsePositiveFloat(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid positive float env var ${name}: "${raw}"`);
  }
  return parsed;
}

function parseBool(raw, fallback = false) {
  if (raw === undefined || raw === '') return fallback;
  return ['true', '1', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

/**
 * Load and validate runtime configuration from environment variables.
 * Never log the returned object directly — it contains server-side secrets.
 */
export function loadConfig(env = process.env) {
  const providerOrder = (env.PROVIDER_ORDER || 'groq,gemini')
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);

  return {
    port: parsePositiveInt(env.PORT, 3000, 'PORT'),
    nodeEnv: env.NODE_ENV || 'development',
    adminApiKey: (env.ADMIN_API_KEY || '').trim(),
    databasePath: env.DB_PATH || './data/gateway.db',
    usdToInr: parsePositiveFloat(env.USD_TO_INR, 84, 'USD_TO_INR'),
    providerOrder,
    providerTimeoutMs: parsePositiveInt(env.PROVIDER_TIMEOUT_MS, 15000, 'PROVIDER_TIMEOUT_MS'),
    providerMaxRetries: parsePositiveInt(env.PROVIDER_MAX_RETRIES, 1, 'PROVIDER_MAX_RETRIES'),
    providerRetryBaseMs: parsePositiveInt(env.PROVIDER_RETRY_BASE_MS, 250, 'PROVIDER_RETRY_BASE_MS'),
    reservationTtlSeconds: parsePositiveInt(
      env.RESERVATION_TTL_SECONDS,
      120,
      'RESERVATION_TTL_SECONDS'
    ),
    enableMockFallback: parseBool(env.ENABLE_MOCK_FALLBACK, false),
    defaultReserveMaxTokens: parsePositiveInt(
      env.DEFAULT_RESERVE_MAX_TOKENS,
      512,
      'DEFAULT_RESERVE_MAX_TOKENS'
    ),
    maxAllowedTokens: parsePositiveInt(env.MAX_ALLOWED_TOKENS, 4096, 'MAX_ALLOWED_TOKENS'),
    maxRequestBodyBytes: parsePositiveInt(env.MAX_REQUEST_BODY_BYTES, 262144, 'MAX_REQUEST_BODY_BYTES'),
    router: {
      cheapModel: (env.ROUTER_CHEAP_MODEL || 'llama-3.1-8b-instant').trim(),
      capableModel: (env.ROUTER_CAPABLE_MODEL || 'llama-3.3-70b-versatile').trim(),
      longPromptChars: parsePositiveInt(
        env.ROUTER_LONG_PROMPT_CHARS,
        1500,
        'ROUTER_LONG_PROMPT_CHARS'
      ),
      maxTokensCheap: parsePositiveInt(
        env.ROUTER_MAX_TOKENS_CHEAP,
        300,
        'ROUTER_MAX_TOKENS_CHEAP'
      ),
    },
    providers: {
      groq: {
        name: 'groq',
        apiKey: (env.GROQ_API_KEY || '').trim(),
        baseUrl: (env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/+$/, ''),
        defaultModel: env.GROQ_DEFAULT_MODEL || 'llama-3.1-8b-instant',
      },
      gemini: {
        name: 'gemini',
        apiKey: (env.GEMINI_API_KEY || '').trim(),
        baseUrl: (
          env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai'
        ).replace(/\/+$/, ''),
        defaultModel: env.GEMINI_DEFAULT_MODEL || 'gemini-2.0-flash',
      },
      openai: {
        name: 'openai',
        apiKey: (env.OPENAI_API_KEY || '').trim(),
        baseUrl: (env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
        defaultModel: env.OPENAI_DEFAULT_MODEL || 'gpt-4o-mini',
      },
      mock: {
        name: 'mock',
        apiKey: 'mock-not-a-secret',
        baseUrl: 'mock://local',
        defaultModel: 'mock-echo-v1',
      },
    },
  };
}

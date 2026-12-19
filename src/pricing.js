/**
 * Model pricing table in integer USD micro-dollars per 1,000,000 tokens.
 * 1 USD = 1,000,000 micro-dollars (e.g. $0.15 / 1M tokens = 150,000 micro-dollars).
 *
 * Integer arithmetic avoids IEEE-754 floating-point drift across thousands of budget checks.
 * Note: Prices change over time — these are conservative snapshots for estimation/accounting.
 */
export const MODEL_PRICING = {
  // Groq (active on console.groq.com as of Dec 2026)
  'openai/gpt-oss-20b': { inputMicrosPer1M: 170_000, outputMicrosPer1M: 360_000 },
  'openai/gpt-oss-120b': { inputMicrosPer1M: 330_000, outputMicrosPer1M: 710_000 },
  // Groq (legacy / kept for compatibility)
  'llama-3.1-8b-instant': { inputMicrosPer1M: 50_000, outputMicrosPer1M: 80_000 },
  'llama-3.3-70b-versatile': { inputMicrosPer1M: 590_000, outputMicrosPer1M: 790_000 },
  'mixtral-8x7b-32768': { inputMicrosPer1M: 240_000, outputMicrosPer1M: 240_000 },

  // Gemini (active as of Dec 2026)
  'gemini-2.5-flash': { inputMicrosPer1M: 300_000, outputMicrosPer1M: 2_500_000 },
  'gemini-2.5-flash-lite': { inputMicrosPer1M: 100_000, outputMicrosPer1M: 400_000 },
  // Gemini (legacy / kept for compatibility)
  'gemini-2.0-flash': { inputMicrosPer1M: 100_000, outputMicrosPer1M: 400_000 },
  'gemini-2.0-flash-lite': { inputMicrosPer1M: 75_000, outputMicrosPer1M: 300_000 },
  'gemini-1.5-flash': { inputMicrosPer1M: 75_000, outputMicrosPer1M: 300_000 },
  'gemini-1.5-pro': { inputMicrosPer1M: 1_250_000, outputMicrosPer1M: 5_000_000 },

  // OpenAI
  'gpt-4o-mini': { inputMicrosPer1M: 150_000, outputMicrosPer1M: 600_000 },
  'gpt-4o': { inputMicrosPer1M: 2_500_000, outputMicrosPer1M: 10_000_000 },

  // Local mock (non-zero tiny cost or explicit test pricing)
  'mock-echo-v1': { inputMicrosPer1M: 100_000, outputMicrosPer1M: 200_000 },
};

// Conservative fallback rate for unknown models so unpriced models are never silently "free".
export const DEFAULT_PRICING = {
  inputMicrosPer1M: 500_000, // $0.50 / 1M input tokens
  outputMicrosPer1M: 1_500_000, // $1.50 / 1M output tokens
};

export function getModelPricing(model) {
  return MODEL_PRICING[model] || DEFAULT_PRICING;
}

/**
 * Compute exact integer cost in micro-dollars (rounded UP so we never systematically undercharge).
 */
export function calculateCostMicros(model, promptTokens, completionTokens) {
  const pricing = getModelPricing(model);
  const safeIn = Math.max(0, Math.floor(Number(promptTokens) || 0));
  const safeOut = Math.max(0, Math.floor(Number(completionTokens) || 0));

  const inputCost = (safeIn * pricing.inputMicrosPer1M) / 1_000_000;
  const outputCost = (safeOut * pricing.outputMicrosPer1M) / 1_000_000;
  return Math.ceil(inputCost + outputCost);
}

/**
 * Rough pre-flight token estimate for chat messages (~4 characters per token + small framing overhead).
 * Used strictly for worst-case budget reservation BEFORE calling the provider.
 * Final billing always uses the provider's reported usage tokens.
 */
export function estimatePromptTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let chars = 0;
  for (const msg of messages) {
    if (typeof msg?.content === 'string') {
      chars += msg.content.length;
    } else if (Array.isArray(msg?.content)) {
      for (const part of msg.content) {
        if (typeof part?.text === 'string') chars += part.text.length;
      }
    }
    chars += 16; // role / framing overhead per message
  }
  return Math.max(1, Math.ceil(chars / 4));
}

export function estimateWorstCaseCostMicros(model, messages, maxOutputTokens) {
  const estIn = estimatePromptTokens(messages);
  const estOut = Math.max(1, Math.floor(Number(maxOutputTokens) || 0));
  // Add a 10% safety margin on estimated prompt tokens to reduce rare under-reservation.
  const paddedIn = Math.ceil(estIn * 1.1);
  return Math.max(1, calculateCostMicros(model, paddedIn, estOut));
}

export function microsToUsd(micros) {
  return Number((micros / 1_000_000).toFixed(6));
}

export function microsToInr(micros, usdToInr = 84) {
  return Number(((micros / 1_000_000) * usdToInr).toFixed(4));
}

export function usdToMicros(usd) {
  const val = Number(usd);
  if (!Number.isFinite(val) || val < 0) return null;
  return Math.round(val * 1_000_000);
}

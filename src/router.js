/**
 * Deterministic, rule-based cheap-vs-capable model router.
 * Called only when the request specifies `"model": "auto"` (or omits `model`).
 *
 * Pure function — no I/O, no provider calls, zero added latency.
 */

const COMPLEX_KEYWORD_RE =
  /\b(step by step|analyze|analyse|prove|debug|refactor|explain why)\b/i;

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join(' ');
  }
  return '';
}

export function route(body, options = {}) {
  const cheapModel = options.cheapModel || 'llama-3.1-8b-instant';
  const capableModel = options.capableModel || 'llama-3.3-70b-versatile';
  const longPromptChars =
    options.longPromptChars !== undefined ? options.longPromptChars : 1500;
  const maxTokensCheap =
    options.maxTokensCheap !== undefined ? options.maxTokensCheap : 300;
  const policy = 'rules-v1';

  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const maxTokens = typeof body?.max_tokens === 'number' ? body.max_tokens : 0;

  let totalChars = 0;
  let systemChars = 0;
  const allTextParts = [];

  for (const msg of messages) {
    const text = extractText(msg?.content);
    totalChars += text.length;
    if (msg?.role === 'system') {
      systemChars += text.length;
    }
    allTextParts.push(text);
  }

  const combinedText = allTextParts.join('\n');

  if (maxTokens > maxTokensCheap) {
    return { model: capableModel, reason: `max_tokens > ${maxTokensCheap}`, policy };
  }
  if (messages.length > 6) {
    return { model: capableModel, reason: 'more than 6 messages', policy };
  }
  if (systemChars > 500) {
    return { model: capableModel, reason: 'system prompt > 500 chars', policy };
  }
  if (totalChars > longPromptChars) {
    return { model: capableModel, reason: `prompt > ${longPromptChars} chars`, policy };
  }
  if (combinedText.includes('```')) {
    return { model: capableModel, reason: 'contains code fence', policy };
  }
  const keywordMatch = combinedText.match(COMPLEX_KEYWORD_RE);
  if (keywordMatch) {
    return {
      model: capableModel,
      reason: `keyword: ${keywordMatch[0].toLowerCase()}`,
      policy,
    };
  }

  return { model: cheapModel, reason: 'short simple prompt', policy };
}

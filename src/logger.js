const REDACTED_KEYS = new Set([
  'authorization',
  'x-admin-key',
  'apikey',
  'api_key',
  'rawkey',
  'raw_key',
  'keyhash',
  'key_hash',
  'secret',
  'password',
]);

function sanitize(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    // Redact anything shaped like common API keys if accidentally passed in logs/errors
    return value
      .replace(/gw_[a-f0-9]{16,}/gi, 'gw_[REDACTED]')
      .replace(/gsk_[A-Za-z0-9_-]{12,}/g, 'gsk_[REDACTED]')
      .replace(/AIza[A-Za-z0-9_-]{16,}/g, 'AIza[REDACTED]')
      .replace(/sk-[A-Za-z0-9_-]{16,}/g, 'sk-[REDACTED]');
  }
  if (Array.isArray(value)) return value.map(sanitize);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (REDACTED_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitize(v);
      }
    }
    return out;
  }
  return value;
}

export function createLogger(silent = false) {
  function write(level, msg, fields = {}) {
    if (silent) return;
    const entry = {
      ts: new Date().toISOString(),
      level,
      msg,
      ...sanitize(fields),
    };
    const stream = level === 'error' ? process.stderr : process.stdout;
    stream.write(`${JSON.stringify(entry)}\n`);
  }

  return {
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
    sanitizeString: (str) => sanitize(String(str ?? '')),
  };
}

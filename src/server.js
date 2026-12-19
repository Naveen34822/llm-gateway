import { loadConfig } from './config.js';
import { createStore } from './db.js';
import { createLogger } from './logger.js';
import { createApp } from './app.js';
import { getActiveProviders } from './providers.js';

const config = loadConfig();
const logger = createLogger();
const store = createStore(config.databasePath, { usdToInr: config.usdToInr });

const activeProviders = getActiveProviders(config).map((p) => p.name);
const maxChainMs =
  Math.max(1, activeProviders.length) *
  config.providerTimeoutMs *
  (1 + config.providerMaxRetries);
if (config.reservationTtlSeconds * 1000 <= maxChainMs) {
  logger.warn('reservation_ttl_too_low', {
    reservation_ttl_seconds: config.reservationTtlSeconds,
    max_provider_chain_ms: maxChainMs,
    note: 'RESERVATION_TTL_SECONDS should exceed max provider timeout x retries to avoid sweeping active requests.',
  });
}

function runReservationSweep(trigger) {
  try {
    const result = store.sweepStaleReservations(config.reservationTtlSeconds);
    if (result.released_count > 0) {
      logger.warn('swept_stale_reservations', {
        trigger,
        released_count: result.released_count,
        released_micros: result.released_micros,
        ttl_seconds: config.reservationTtlSeconds,
      });
    }
  } catch (err) {
    logger.error('reservation_sweep_failed', {
      trigger,
      error: err?.message || 'Unknown error',
    });
  }
}

runReservationSweep('startup');
const sweepInterval = setInterval(() => runReservationSweep('interval'), 60_000);
sweepInterval.unref();

if (!config.adminApiKey) {
  logger.warn('admin_api_key_missing', {
    note: 'ADMIN_API_KEY is not set; /admin/* endpoints will return 503.',
  });
}

if (activeProviders.length === 0) {
  logger.warn('no_providers_configured', {
    note: 'Set GROQ_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY or PROVIDER_ORDER=mock.',
  });
}

const app = createApp({ config, store, logger });
const server = app.listen(config.port, () => {
  logger.info('gateway_started', {
    port: config.port,
    node_env: config.nodeEnv,
    db_path: config.databasePath,
    providers: activeProviders,
    provider_timeout_ms: config.providerTimeoutMs,
    reservation_ttl_seconds: config.reservationTtlSeconds,
  });
});

function shutdown(signal) {
  logger.info('shutdown_initiated', { signal });
  clearInterval(sweepInterval);
  server.close(() => {
    try {
      store.close();
      logger.info('shutdown_complete');
      process.exit(0);
    } catch (err) {
      logger.error('shutdown_db_close_failed', { error: err?.message });
      process.exit(1);
    }
  });

  setTimeout(() => {
    logger.error('shutdown_forced');
    process.exit(1);
  }, 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

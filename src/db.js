import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import { microsToUsd, microsToInr } from './pricing.js';

export function createStore(databasePath, { usdToInr = 84 } = {}) {
  if (databasePath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  }

  const db = new Database(databasePath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      budget_micros INTEGER NOT NULL CHECK (budget_micros >= 0),
      spent_micros INTEGER NOT NULL DEFAULT 0 CHECK (spent_micros >= 0),
      reserved_micros INTEGER NOT NULL DEFAULT 0 CHECK (reserved_micros >= 0),
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS usage_logs (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
      key_prefix TEXT NOT NULL,
      provider TEXT,
      model TEXT,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      cost_micros INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      fallback_used INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      requested_model TEXT,
      route_reason TEXT,
      baseline_cost_micros INTEGER,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reservations (
      id TEXT PRIMARY KEY,
      key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
      reserved_micros INTEGER NOT NULL CHECK (reserved_micros > 0),
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_usage_logs_key_created
      ON usage_logs(key_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_api_keys_hash
      ON api_keys(key_hash);
    CREATE INDEX IF NOT EXISTS idx_reservations_created_at
      ON reservations(created_at);
  `);

  // Safe additive migration for existing SQLite databases created before router metrics.
  const usageColumns = new Set(
    db.prepare('PRAGMA table_info(usage_logs)').all().map((col) => col.name)
  );
  if (!usageColumns.has('requested_model')) {
    db.exec('ALTER TABLE usage_logs ADD COLUMN requested_model TEXT');
  }
  if (!usageColumns.has('route_reason')) {
    db.exec('ALTER TABLE usage_logs ADD COLUMN route_reason TEXT');
  }
  if (!usageColumns.has('baseline_cost_micros')) {
    db.exec('ALTER TABLE usage_logs ADD COLUMN baseline_cost_micros INTEGER');
  }

  const stmts = {
    insertKey: db.prepare(`
      INSERT INTO api_keys (id, name, key_prefix, key_hash, budget_micros, spent_micros, reserved_micros, active, created_at)
      VALUES (@id, @name, @key_prefix, @key_hash, @budget_micros, 0, 0, 1, @created_at)
    `),
    getKeyById: db.prepare(`SELECT * FROM api_keys WHERE id = ?`),
    getKeyByHash: db.prepare(`SELECT * FROM api_keys WHERE key_hash = ?`),
    listKeys: db.prepare(`SELECT * FROM api_keys ORDER BY created_at DESC`),
    updateKey: db.prepare(`
      UPDATE api_keys
      SET name = @name,
          budget_micros = @budget_micros,
          active = @active
      WHERE id = @id
    `),
    deleteKey: db.prepare(`DELETE FROM api_keys WHERE id = ?`),
    insertReservation: db.prepare(`
      INSERT INTO reservations (id, key_id, reserved_micros, created_at)
      VALUES (@id, @key_id, @reserved_micros, @created_at)
    `),
    deleteReservation: db.prepare(`DELETE FROM reservations WHERE id = ?`),
    selectExpiredReservations: db.prepare(`
      SELECT id, key_id, reserved_micros
      FROM reservations
      WHERE created_at < ?
    `),
    releaseReservedAmount: db.prepare(`
      UPDATE api_keys
      SET reserved_micros = MAX(0, reserved_micros - @reserve_micros)
      WHERE id = @id
    `),
    addSpentAmount: db.prepare(`
      UPDATE api_keys
      SET spent_micros = spent_micros + @actual_micros
      WHERE id = @id
    `),
    reserveIncrement: db.prepare(`
      UPDATE api_keys
      SET reserved_micros = reserved_micros + ?
      WHERE id = ?
    `),
    insertUsage: db.prepare(`
      INSERT INTO usage_logs (
        id, request_id, key_id, key_prefix, provider, model,
        prompt_tokens, completion_tokens, total_tokens, cost_micros,
        latency_ms, status, fallback_used, error_message,
        requested_model, route_reason, baseline_cost_micros, created_at
      ) VALUES (
        @id, @request_id, @key_id, @key_prefix, @provider, @model,
        @prompt_tokens, @completion_tokens, @total_tokens, @cost_micros,
        @latency_ms, @status, @fallback_used, @error_message,
        @requested_model, @route_reason, @baseline_cost_micros, @created_at
      )
    `),
    usageSummary: db.prepare(`
      SELECT
        COUNT(*) AS total_requests,
        SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS succeeded_requests,
        SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS failed_requests,
        SUM(CASE WHEN fallback_used = 1 THEN 1 ELSE 0 END) AS fallback_requests,
        SUM(CASE WHEN route_reason IS NOT NULL AND status = 'ok' THEN 1 ELSE 0 END) AS routed_requests,
        SUM(CASE WHEN route_reason = 'short simple prompt' AND status = 'ok' THEN 1 ELSE 0 END) AS cheap_count,
        SUM(CASE WHEN route_reason IS NOT NULL AND route_reason != 'short simple prompt' AND status = 'ok' THEN 1 ELSE 0 END) AS capable_count,
        COALESCE(SUM(CASE WHEN route_reason IS NOT NULL AND status = 'ok' AND baseline_cost_micros IS NOT NULL THEN baseline_cost_micros - cost_micros ELSE 0 END), 0) AS estimated_savings_micros,
        COALESCE(SUM(prompt_tokens), 0) AS total_prompt_tokens,
        COALESCE(SUM(completion_tokens), 0) AS total_completion_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(cost_micros), 0) AS logged_cost_micros
      FROM usage_logs
      WHERE key_id = ?
    `),
    usageByModel: db.prepare(`
      SELECT
        provider,
        model,
        COUNT(*) AS requests,
        COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(cost_micros), 0) AS cost_micros
      FROM usage_logs
      WHERE key_id = ? AND status = 'ok'
      GROUP BY provider, model
      ORDER BY cost_micros DESC
    `),
    recentUsage: db.prepare(`
      SELECT
        request_id, provider, model, prompt_tokens, completion_tokens, total_tokens,
        cost_micros, latency_ms, status, fallback_used, error_message,
        requested_model, route_reason, baseline_cost_micros, created_at
      FROM usage_logs
      WHERE key_id = ?
      ORDER BY created_at DESC
      LIMIT ?
    `),
  };

  function formatKeyRow(row) {
    if (!row) return null;
    const remainingMicros = Math.max(0, row.budget_micros - row.spent_micros - row.reserved_micros);
    return {
      id: row.id,
      name: row.name,
      key_prefix: row.key_prefix,
      active: Boolean(row.active),
      budget_micros: row.budget_micros,
      spent_micros: row.spent_micros,
      reserved_micros: row.reserved_micros,
      remaining_micros: remainingMicros,
      budget_usd: microsToUsd(row.budget_micros),
      spent_usd: microsToUsd(row.spent_micros),
      reserved_usd: microsToUsd(row.reserved_micros),
      remaining_usd: microsToUsd(remainingMicros),
      spent_inr: microsToInr(row.spent_micros, usdToInr),
      budget_inr: microsToInr(row.budget_micros, usdToInr),
      created_at: row.created_at,
    };
  }

  /**
   * Atomic Phase 1: check auth + budget headroom and reserve worst-case cost
   * inside a single SQLite BEGIN IMMEDIATE write transaction.
   *
   * Because better-sqlite3 is synchronous and BEGIN IMMEDIATE acquires the
   * RESERVED write lock up front, two concurrent requests on the same key
   * CANNOT both pass this check against stale spent_micros.
   */
  const reserveBudgetTx = db.transaction((keyHash, reserveMicros) => {
    const row = stmts.getKeyByHash.get(keyHash);
    if (!row) {
      return { ok: false, reason: 'invalid_key' };
    }
    if (!row.active) {
      return { ok: false, reason: 'inactive_key', key: formatKeyRow(row) };
    }
    const availableMicros = row.budget_micros - row.spent_micros - row.reserved_micros;
    if (reserveMicros > availableMicros) {
      return {
        ok: false,
        reason: 'budget_exceeded',
        key: formatKeyRow(row),
        required_micros: reserveMicros,
        available_micros: Math.max(0, availableMicros),
      };
    }

    const reservationId = `resv_${crypto.randomBytes(10).toString('hex')}`;
    stmts.insertReservation.run({
      id: reservationId,
      key_id: row.id,
      reserved_micros: reserveMicros,
      created_at: Date.now(),
    });
    stmts.reserveIncrement.run(reserveMicros, row.id);
    const updated = stmts.getKeyById.get(row.id);
    return {
      ok: true,
      key: formatKeyRow(updated),
      reservation_id: reservationId,
      reserved_micros: reserveMicros,
    };
  });

  /**
   * Atomic Phase 2a: delete reservation row (releasing reserved_micros ONLY if it wasn't
   * already swept by TTL recovery), charge actual cost, and persist usage log.
   */
  const settleSuccessTx = db.transaction((keyId, reservationId, reserveMicros, actualMicros, logEntry) => {
    const deleted = stmts.deleteReservation.run(reservationId);
    if (deleted.changes > 0) {
      stmts.releaseReservedAmount.run({ id: keyId, reserve_micros: reserveMicros });
    }
    stmts.addSpentAmount.run({ id: keyId, actual_micros: actualMicros });
    stmts.insertUsage.run({
      id: `log_${crypto.randomBytes(10).toString('hex')}`,
      ...logEntry,
      requested_model: logEntry.requested_model ?? null,
      route_reason: logEntry.route_reason ?? null,
      baseline_cost_micros: logEntry.baseline_cost_micros ?? null,
      cost_micros: actualMicros,
      created_at: new Date().toISOString(),
    });
    return formatKeyRow(stmts.getKeyById.get(keyId));
  });

  /**
   * Atomic Phase 2b: delete reservation row (preventing double-release if already swept)
   * and persist failed request log (zero cost).
   */
  const settleFailureTx = db.transaction((keyId, reservationId, reserveMicros, logEntry) => {
    const deleted = stmts.deleteReservation.run(reservationId);
    if (deleted.changes > 0) {
      stmts.releaseReservedAmount.run({ id: keyId, reserve_micros: reserveMicros });
    }
    stmts.insertUsage.run({
      id: `log_${crypto.randomBytes(10).toString('hex')}`,
      ...logEntry,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      cost_micros: 0,
      requested_model: logEntry.requested_model ?? null,
      route_reason: logEntry.route_reason ?? null,
      baseline_cost_micros: null,
      created_at: new Date().toISOString(),
    });
    return formatKeyRow(stmts.getKeyById.get(keyId));
  });

  /**
   * Crash-safety sweep: release any in-flight reservations older than `ttlSeconds`.
   * Runs inside a single BEGIN IMMEDIATE transaction so delete + decrement are atomic.
   */
  const sweepStaleReservationsTx = db.transaction((ttlSeconds) => {
    const cutoff = Date.now() - ttlSeconds * 1000;
    const expired = stmts.selectExpiredReservations.all(cutoff);
    let releasedMicros = 0;

    for (const row of expired) {
      const deleted = stmts.deleteReservation.run(row.id);
      if (deleted.changes > 0) {
        stmts.releaseReservedAmount.run({
          id: row.key_id,
          reserve_micros: row.reserved_micros,
        });
        releasedMicros += row.reserved_micros;
      }
    }

    return { released_count: expired.length, released_micros: releasedMicros };
  });

  return {
    ping() {
      db.prepare('SELECT 1').get();
      return true;
    },

    createKey({ name, keyPrefix, keyHash, budgetMicros }) {
      const id = `key_${crypto.randomBytes(8).toString('hex')}`;
      const createdAt = new Date().toISOString();
      stmts.insertKey.run({
        id,
        name,
        key_prefix: keyPrefix,
        key_hash: keyHash,
        budget_micros: budgetMicros,
        created_at: createdAt,
      });
      return formatKeyRow(stmts.getKeyById.get(id));
    },

    listKeys() {
      return stmts.listKeys.all().map(formatKeyRow);
    },

    getKeyById(id) {
      return formatKeyRow(stmts.getKeyById.get(id));
    },

    getKeyByHash(keyHash) {
      return formatKeyRow(stmts.getKeyByHash.get(keyHash));
    },

    updateKey(id, patch) {
      const existing = stmts.getKeyById.get(id);
      if (!existing) return null;
      const name = patch.name !== undefined ? String(patch.name).trim() : existing.name;
      const budgetMicros =
        patch.budgetMicros !== undefined ? patch.budgetMicros : existing.budget_micros;
      const active =
        patch.active !== undefined ? (patch.active ? 1 : 0) : existing.active;
      stmts.updateKey.run({ id, name, budget_micros: budgetMicros, active });
      return formatKeyRow(stmts.getKeyById.get(id));
    },

    deleteKey(id) {
      const result = stmts.deleteKey.run(id);
      return result.changes > 0;
    },

    reserveBudget({ keyHash, reserveMicros }) {
      return reserveBudgetTx.immediate(keyHash, reserveMicros);
    },

    settleSuccess({ keyId, reservationId, reserveMicros, actualMicros, logEntry }) {
      return settleSuccessTx.immediate(keyId, reservationId, reserveMicros, actualMicros, logEntry);
    },

    settleFailure({ keyId, reservationId, reserveMicros, logEntry }) {
      return settleFailureTx.immediate(keyId, reservationId, reserveMicros, logEntry);
    },

    sweepStaleReservations(ttlSeconds) {
      return sweepStaleReservationsTx.immediate(ttlSeconds);
    },

    getUsageForKey(keyId, { limit = 50 } = {}) {
      const key = formatKeyRow(stmts.getKeyById.get(keyId));
      if (!key) return null;

      const safeLimit = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50));
      const summary = stmts.usageSummary.get(keyId);
      const byModel = stmts.usageByModel.all(keyId).map((row) => ({
        provider: row.provider,
        model: row.model,
        requests: row.requests,
        prompt_tokens: row.prompt_tokens,
        completion_tokens: row.completion_tokens,
        total_tokens: row.total_tokens,
        cost_micros: row.cost_micros,
        cost_usd: microsToUsd(row.cost_micros),
        cost_inr: microsToInr(row.cost_micros, usdToInr),
      }));
      const recentRequests = stmts.recentUsage.all(keyId, safeLimit).map((row) => ({
        request_id: row.request_id,
        provider: row.provider,
        model: row.model,
        prompt_tokens: row.prompt_tokens,
        completion_tokens: row.completion_tokens,
        total_tokens: row.total_tokens,
        cost_micros: row.cost_micros,
        cost_usd: microsToUsd(row.cost_micros),
        cost_inr: microsToInr(row.cost_micros, usdToInr),
        latency_ms: row.latency_ms,
        status: row.status,
        fallback_used: Boolean(row.fallback_used),
        error_message: row.error_message,
        requested_model: row.requested_model,
        route_reason: row.route_reason,
        baseline_cost_micros: row.baseline_cost_micros,
        created_at: row.created_at,
      }));

      const estimatedSavingsMicros = summary.estimated_savings_micros || 0;

      return {
        key,
        usd_to_inr: usdToInr,
        totals: {
          total_requests: summary.total_requests || 0,
          succeeded_requests: summary.succeeded_requests || 0,
          failed_requests: summary.failed_requests || 0,
          fallback_requests: summary.fallback_requests || 0,
          routed_requests: summary.routed_requests || 0,
          cheap_count: summary.cheap_count || 0,
          capable_count: summary.capable_count || 0,
          estimated_savings_micros: estimatedSavingsMicros,
          estimated_savings_usd: microsToUsd(estimatedSavingsMicros),
          estimated_savings_inr: microsToInr(estimatedSavingsMicros, usdToInr),
          total_prompt_tokens: summary.total_prompt_tokens || 0,
          total_completion_tokens: summary.total_completion_tokens || 0,
          total_tokens: summary.total_tokens || 0,
          spent_micros: key.spent_micros,
          spent_usd: key.spent_usd,
          spent_inr: key.spent_inr,
          reserved_micros: key.reserved_micros,
          reserved_usd: key.reserved_usd,
          remaining_micros: key.remaining_micros,
          remaining_usd: key.remaining_usd,
          budget_usd: key.budget_usd,
          budget_inr: key.budget_inr,
        },
        by_model: byModel,
        recent_requests: recentRequests,
      };
    },

    close() {
      db.close();
    },
  };
}

import { store } from './store.js';
import { logger } from './logger.js';

/**
 * Feature flag service for gradual rollout of behavior changes.
 * Uses a simple in-store implementation for per-entity targeting with stable keys.
 *
 * Flags are evaluated with a timeout and default fallback, ensuring no unbounded
 * latency in request paths — following retry.js's bounded-external-call philosophy.
 * When the flag service is unavailable or times out, the flag evaluates to its default.
 *
 * Flag evaluation is logged with the correlation ID passed by the caller, so flagged
 * behavior changes are traceable via jobLogger.
 */

const FLAG_PREFIX = 'feature-flag:';
const INDEX = 'feature-flag-index';
const defaults = new Map();
const FLAG_TIMEOUT_MS = 100; // Bounded timeout for flag evaluation

/**
 * Define a feature flag with its schema.
 * @param {string} name - Flag name (e.g., 'preferEstablishedRouting')
 * @param {boolean} defaultValue - Default when flag is not configured or times out
 * @param {string} description - Human-readable description
 */
export function defineFlag(name, defaultValue = false, description = '') {
  defaults.set(name, defaultValue);
  return { name, defaultValue, description };
}

/**
 * Evaluate a feature flag for a specific targeting key (e.g., payerAddress, workerId).
 * Returns the flag value with optional percentage rollout (0-100).
 *
 * @param {string} flagName - Name of the flag
 * @param {string} targetKey - Stable key for consistent targeting (payerAddress, workerId, IP, etc.)
 * @param {number} rolloutPercentage - Percentage of users to enable flag for (0-100)
 * @param {string} correlationId - Log correlation ID for traceability
 * @returns {Promise<boolean>} - Flag value, default if unavailable
 */
export async function evaluateFlag(flagName, targetKey, rolloutPercentage, correlationId = '') {
  if (!flagName || !targetKey) return false;

  const fallback = defaults.get(flagName) ?? false;
  let timer;
  try {
    // Bounded timeout: flag evaluation is non-critical, never stalls request paths
    const promise = (async () => {
      const record = await store.get(FLAG_PREFIX + flagName);
      if (!record || !record.enabled) return record?.default ?? fallback;

      // Deterministic hash-based rollout: same key always gets same treatment
      rolloutPercentage ??= record.rolloutPercentage;
      const hash = hashKey(targetKey + flagName);
      const rollout = (hash % 100) + 1; // 1-100
      const enabled = rollout <= rolloutPercentage;

      logger.debug(
        { flagName, targetKey, rolloutPercentage, hash, rollout, enabled, correlationId },
        'feature flag evaluated',
      );
      return enabled;
    })();

    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), FLAG_TIMEOUT_MS);
    });

    return await Promise.race([promise, timeoutPromise]);
  } catch (err) {
    logger.warn({ err, flagName, targetKey, correlationId }, 'feature flag evaluation failed, using default');
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Set or update a feature flag configuration.
 * Admin-only operation (gate at route layer with requireAdmin).
 */
export async function setFlag(name, { enabled = false, default: defaultValue = false, rolloutPercentage = 0 } = {}) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('flag name must be a non-empty string');
  }
  if (!Number.isFinite(rolloutPercentage) || rolloutPercentage < 0 || rolloutPercentage > 100) {
    throw new Error('rolloutPercentage must be a number between 0 and 100');
  }

  const record = { name, enabled, default: defaultValue, rolloutPercentage, updatedAt: Date.now() };
  await store.set(FLAG_PREFIX + name, record);
  await store.hsetnx(INDEX, FLAG_PREFIX + name, true);
  return record;
}

/**
 * Get feature flag configuration.
 */
export async function getFlag(name) {
  return store.get(FLAG_PREFIX + name);
}

/**
 * List all configured feature flags.
 */
export async function listFlags(readStore = store) {
  const keys = Object.keys(await readStore.hgetall(INDEX));
  return (await Promise.all(keys.map(key => readStore.get(key)))).filter(Boolean);
}

/**
 * Delete a feature flag.
 */
export async function deleteFlag(name) {
  await store.delete(FLAG_PREFIX + name);
  await store.hdel(INDEX, FLAG_PREFIX + name);
}

/**
 * Deterministic hash function for rollout consistency.
 * Same input always produces same output, ensuring a given key
 * gets consistent treatment across repeated evaluations.
 */
function hashKey(key) {
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    const char = key.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return Math.abs(hash);
}

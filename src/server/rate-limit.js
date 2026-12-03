const DEFAULT_LIMIT = 5;
const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_MAX_KEYS = 10000;

export function createRateLimiter({
  limit = DEFAULT_LIMIT,
  windowMs = DEFAULT_WINDOW_MS,
  maxKeys = DEFAULT_MAX_KEYS,
  now = Date.now,
} = {}) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('Rate limit must be a positive integer.');
  }
  if (!Number.isInteger(windowMs) || windowMs < 1) {
    throw new RangeError('Rate limit window must be a positive integer.');
  }
  if (!Number.isInteger(maxKeys) || maxKeys < 1) {
    throw new RangeError('Rate limit key capacity must be a positive integer.');
  }
  if (typeof now !== 'function') {
    throw new TypeError('Rate limit clock must be a function.');
  }

  const windows = new Map();
  let nextPruneAt = 0;

  return function isAllowed(key) {
    const timestamp = now();

    if (timestamp >= nextPruneAt) {
      for (const [storedKey, entry] of windows) {
        if (timestamp - entry.startedAt >= windowMs) windows.delete(storedKey);
      }
      nextPruneAt = timestamp + Math.min(windowMs, 60_000);
    }

    let entry = windows.get(key);
    if (entry && timestamp - entry.startedAt >= windowMs) {
      windows.delete(key);
      entry = undefined;
    }

    if (!entry) {
      if (windows.size >= maxKeys) {
        const oldestKey = windows.keys().next().value;
        if (oldestKey !== undefined) windows.delete(oldestKey);
      }

      entry = { startedAt: timestamp, count: 0 };
      windows.set(key, entry);
    }

    entry.count += 1;
    if (entry.count <= limit) return { allowed: true, retryAfter: 0 };

    return {
      allowed: false,
      retryAfter: Math.max(1, Math.ceil((entry.startedAt + windowMs - timestamp) / 1000)),
    };
  };
}

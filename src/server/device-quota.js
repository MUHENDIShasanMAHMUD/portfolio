import { createHmac } from 'node:crypto';

const RESERVE_SCRIPT = `
local legacy = tonumber(redis.call('GET', KEYS[1]) or '0')
local stable = tonumber(redis.call('GET', KEYS[2]) or '0')
local current = math.max(legacy, stable)
local limit = tonumber(ARGV[1])
if current >= limit then
  return {0, current}
end
local updatedLegacy = redis.call('INCR', KEYS[1])
local updatedStable = redis.call('INCR', KEYS[2])
return {1, math.max(updatedLegacy, updatedStable)}
`;

const RELEASE_SCRIPT = `
local function release(key)
  local current = tonumber(redis.call('GET', key) or '0')
  if current <= 1 then
    redis.call('DEL', key)
    return 0
  end
  return redis.call('DECR', key)
end
return math.max(release(KEYS[1]), release(KEYS[2]))
`;

function cleanText(value, maxLength = 500) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLength)
    : '';
}

function parseUnlimitedDeviceHashes(value) {
  if (value === undefined || value === null) return new Set();
  if (typeof value !== 'string') {
    throw new TypeError('UNLIMITED_DEVICE_HASHES must be a comma-separated string.');
  }
  if (value.trim() === '') return new Set();
  const hashes = value.split(',').map((hash) => hash.trim().toLowerCase()).filter(Boolean);
  if (hashes.some((hash) => !/^[a-f0-9]{64}$/.test(hash))) {
    throw new Error('UNLIMITED_DEVICE_HASHES must contain 64-character hexadecimal hashes.');
  }
  return new Set(hashes);
}

export function createUpstashDeviceQuota({
  url,
  token,
  fingerprintSecret,
  unlimitedDeviceHashes,
  fetchImpl = globalThis.fetch,
  limit = 2,
} = {}) {
  if (!url || !token || !fingerprintSecret) {
    throw new Error('Missing Upstash or feedback fingerprint configuration.');
  }
  if (Buffer.byteLength(fingerprintSecret, 'utf8') < 32) {
    throw new Error('Feedback fingerprint secret must be at least 32 bytes.');
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('Device feedback limit must be a positive integer.');
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('Upstash fetch implementation must be a function.');
  }

  let endpoint;
  try {
    endpoint = new URL(url);
  } catch {
    throw new Error('Upstash Redis REST URL is invalid.');
  }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) {
    throw new Error('Upstash Redis REST URL must use HTTPS and contain no credentials.');
  }

  const endpointUrl = endpoint.toString().replace(/\/$/, '');
  const unlimitedHashes = parseUnlimitedDeviceHashes(unlimitedDeviceHashes);

  async function execute(...command) {
    const response = await fetchImpl(endpointUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(5000),
    });

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error(`Upstash Redis returned invalid JSON (HTTP ${response.status}).`);
    }

    if (!response.ok) {
      throw new Error(`Upstash Redis request failed (HTTP ${response.status}).`);
    }
    if (payload?.error) {
      throw new Error('Upstash Redis rejected the quota command.');
    }

    return payload?.result;
  }

  function getFingerprints({ ip, userAgent, platform, screen }) {
    const identity = [
      cleanText(ip, 128) || 'unknown',
      cleanText(userAgent, 1000),
    ];
    const stable = createHmac('sha256', fingerprintSecret)
      .update(JSON.stringify(identity))
      .digest('hex');
    const legacy = createHmac('sha256', fingerprintSecret)
      .update(JSON.stringify([
        ...identity,
        cleanText(platform, 120),
        cleanText(screen, 40),
      ]))
      .digest('hex');
    return { legacy, stable };
  }

  function getUsage(result) {
    const used = result === null ? 0 : Number(result);
    if (!Number.isInteger(used) || used < 0) {
      throw new Error('Upstash Redis returned an invalid usage count.');
    }
    return used;
  }

  return {
    async getStatus(device) {
    const { legacy, stable } = getFingerprints(device);
    if (unlimitedHashes.has(legacy) || unlimitedHashes.has(stable)) {
        return { used: 0, remaining: limit };
      }

    const keys = [
      `feedback:device:v1:${legacy}`,
      `feedback:device:v2:${stable}`,
    ];
    const values = await Promise.all(keys.map((key) => execute('GET', key)));
    const used = Math.max(...values.map(getUsage));
      return { used, remaining: Math.max(0, limit - used) };
    },
    async reserve(device) {
    const { legacy, stable } = getFingerprints(device);
    if (unlimitedHashes.has(legacy) || unlimitedHashes.has(stable)) {
        return {
          allowed: true,
          used: 0,
          remaining: limit,
          async release() {},
        };
      }

      const keys = [
        `feedback:device:v1:${legacy}`,
        `feedback:device:v2:${stable}`,
      ];
      const result = await execute('EVAL', RESERVE_SCRIPT, '2', ...keys, String(limit));
      if (!Array.isArray(result) || result.length !== 2) {
        throw new Error('Upstash Redis returned an invalid quota result.');
      }

      const allowed = Number(result[0]) === 1;
      const used = Number(result[1]);
      if (!Number.isInteger(used) || used < 0) {
        throw new Error('Upstash Redis returned an invalid usage count.');
      }

      let released = false;
      return {
        allowed,
        used,
        remaining: Math.max(0, limit - used),
        async release() {
          if (!allowed || released) return;
          await execute('EVAL', RELEASE_SCRIPT, '2', ...keys, String(limit));
          released = true;
        },
      };
    },
  };
}

import { createHmac } from 'node:crypto';

const RESERVE_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local limit = tonumber(ARGV[1])
if current >= limit then
  return {0, current}
end
local updated = redis.call('INCR', KEYS[1])
return {1, updated}
`;

const RELEASE_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if current <= 1 then
  redis.call('DEL', KEYS[1])
  return 0
end
return redis.call('DECR', KEYS[1])
`;

function cleanText(value, maxLength = 500) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLength)
    : '';
}

export function createUpstashDeviceQuota({
  url,
  token,
  fingerprintSecret,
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

  async function execute(script, key, argument) {
    const response = await fetchImpl(endpointUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(['EVAL', script, '1', key, String(argument)]),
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

  return {
    async reserve({ ip, userAgent, platform, screen }) {
      const fingerprint = createHmac('sha256', fingerprintSecret)
        .update(JSON.stringify([
          cleanText(ip, 128) || 'unknown',
          cleanText(userAgent, 1000),
          cleanText(platform, 120),
          cleanText(screen, 40),
        ]))
        .digest('hex');
      const key = `feedback:device:v1:${fingerprint}`;
      const result = await execute(RESERVE_SCRIPT, key, limit);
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
          await execute(RELEASE_SCRIPT, key, limit);
          released = true;
        },
      };
    },
  };
}

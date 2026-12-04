import { randomUUID } from 'node:crypto';

const PENDING_TTL_SECONDS = 60 * 60 * 24 * 30;
const APPROVE_SCRIPT = `
local review = redis.call('GET', KEYS[1])
if not review then
  return false
end
local decoded = cjson.decode(review)
redis.call('LPUSH', 'feedback:approved', review)
redis.call('LTRIM', 'feedback:approved', 0, 19)
redis.call('HINCRBY', 'feedback:stats', 'count', 1)
redis.call('HINCRBY', 'feedback:stats', 'sum', decoded.rating)
redis.call('DEL', KEYS[1])
return review
`;

function publicReview(review) {
  return {
    id: review.id,
    rating: review.rating,
    comment: review.comment,
    lang: review.lang,
    createdAt: review.createdAt,
  };
}

export function createFeedbackStore({
  url,
  token,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!url || !token) {
    throw new Error('Missing Upstash feedback storage configuration.');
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
    if (!response.ok || payload?.error) {
      throw new Error(`Upstash Redis command failed (HTTP ${response.status}).`);
    }
    return payload?.result;
  }

  return {
    async savePending(review) {
      const safeReview = publicReview(review);
      return execute(
        'SET',
        `feedback:pending:${safeReview.id}`,
        JSON.stringify(safeReview),
        'EX',
        String(PENDING_TTL_SECONDS),
      );
    },
    async getPending(id) {
      const result = await execute('GET', `feedback:pending:${id}`);
      return typeof result === 'string' ? JSON.parse(result) : null;
    },
    async approve(id) {
      const result = await execute(
        'EVAL',
        APPROVE_SCRIPT,
        '1',
        `feedback:pending:${id}`,
      );
      return typeof result === 'string' ? JSON.parse(result) : null;
    },
    async reject(id) {
      return Number(await execute('DEL', `feedback:pending:${id}`)) > 0;
    },
    async getPublicFeedback() {
      const [countValue, sumValue, entries] = await Promise.all([
        execute('HGET', 'feedback:stats', 'count'),
        execute('HGET', 'feedback:stats', 'sum'),
        execute('LRANGE', 'feedback:approved', '0', '19'),
      ]);
      const count = Number(countValue) || 0;
      const sum = Number(sumValue) || 0;
      const reviews = (Array.isArray(entries) ? entries : [])
        .map((entry) => publicReview(JSON.parse(entry)));
      return {
        average: count > 0 ? Number((sum / count).toFixed(1)) : 0,
        count,
        reviews,
      };
    },
  };
}

export function createFeedbackReview({ rating, comment, lang }) {
  return {
    id: randomUUID(),
    rating,
    comment,
    lang: lang === 'en' || lang === 'ar' ? lang : 'tr',
    createdAt: new Date().toISOString(),
  };
}

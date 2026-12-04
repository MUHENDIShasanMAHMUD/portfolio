import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { createUpstashDeviceQuota } from '../src/server/device-quota.js';
import { handleFeedback, handleFeedbackQuota } from '../src/server/feedback.js';
import { createRateLimiter } from '../src/server/rate-limit.js';

const testEnv = {
  TELEGRAM_BOT_TOKEN: 'test-token-not-a-credential',
  TELEGRAM_CHAT_ID: 'test-chat-id',
};
let testClientAddress = 0;

function createTestFeedbackStore() {
  const pending = new Map();
  const approved = [];
  let sum = 0;
  return {
    pending,
    async savePending(review) {
      pending.set(review.id, review);
    },
    async getPending(id) {
      return pending.get(id) ?? null;
    },
    async approve(id) {
      const review = pending.get(id);
      if (!review) return null;
      pending.delete(id);
      approved.unshift(review);
      sum += review.rating;
      return review;
    },
    async reject(id) {
      return pending.delete(id);
    },
    async getPublicFeedback() {
      return {
        average: approved.length ? Number((sum / approved.length).toFixed(1)) : 0,
        count: approved.length,
        reviews: approved.slice(0, 20),
      };
    },
  };
}

const defaultTestFeedbackStore = createTestFeedbackStore();

function createTestQuota(limit = 2) {
  const counts = new Map();

  return {
    async reserve({ ip, userAgent, platform, screen }) {
      const key = [ip, userAgent, platform, screen].join('|');
      const current = counts.get(key) ?? 0;
      if (current >= limit) {
        return { allowed: false, used: current, remaining: 0, release: async () => {} };
      }

      const used = current + 1;
      counts.set(key, used);
      let released = false;
      return {
        allowed: true,
        used,
        remaining: limit - used,
        async release() {
          if (released) return;
          released = true;
          if (used === 1) counts.delete(key);
          else counts.set(key, used - 1);
        },
      };
    },
  };
}

const defaultTestQuota = createTestQuota(100);

function makeRequest({ method = 'POST', headers = {}, body } = {}) {
  const requestBody = typeof body === 'string'
    ? body
    : body === undefined
      ? undefined
      : JSON.stringify(body);
  const requestHeaders = new Headers(headers);
  if (!requestHeaders.has('x-real-ip')) {
    testClientAddress += 1;
    requestHeaders.set('x-real-ip', `198.51.100.${testClientAddress}`);
  }
  if (!requestHeaders.has('user-agent')) {
    requestHeaders.set('user-agent', 'Feedback test browser/1.0');
  }

  return new Request('https://hasantechlab.com/api/feedback', {
    method,
    headers: requestHeaders,
    body: requestBody,
  });
}

async function submit(options, dependencies = {}) {
  return handleFeedback(makeRequest(options), {
    env: testEnv,
    fetchImpl: async () => Response.json({ ok: true }),
    deviceQuota: defaultTestQuota,
    feedbackStore: defaultTestFeedbackStore,
    ...dependencies,
  });
}

test('feedback handler validates input and handles notification outcomes', async (t) => {
  const jsonHeaders = { 'content-type': 'application/json' };

  await t.test('rejects unsupported methods and content types', async () => {
    assert.equal((await submit({ method: 'GET' })).status, 405);
    assert.equal((await submit({ headers: { 'content-type': 'text/plain' } })).status, 415);
    assert.equal((await submit({
      headers: { 'content-type': 'application/jsonp' },
      body: { rating: 4, comment: 'hello' },
    })).status, 415);
  });

  await t.test('rejects malformed, empty, invalid, and oversized input', async () => {
    assert.equal((await submit({ headers: jsonHeaders, body: '{' })).status, 400);
    assert.equal((await submit({ headers: jsonHeaders, body: { comment: 'hello' } })).status, 400);
    assert.equal((await submit({
      headers: jsonHeaders,
      body: { rating: 6, comment: 'hello' },
    })).status, 400);
    assert.equal((await submit({
      headers: jsonHeaders,
      body: { rating: 4, comment: '   ' },
    })).status, 400);
    assert.equal((await submit({
      headers: jsonHeaders,
      body: { rating: 4, comment: 'x'.repeat(1001) },
    })).status, 400);

    const validBody = JSON.stringify({ rating: 4, comment: 'hello' });
    const bodyAtLimit = `${' '.repeat(5000 - Buffer.byteLength(validBody))}${validBody}`;
    assert.equal(Buffer.byteLength(bodyAtLimit), 5000);
    assert.equal((await submit({ headers: jsonHeaders, body: bodyAtLimit })).status, 200);

    const oversizedBody = JSON.stringify({
      rating: 4,
      comment: 'hello',
      padding: '🙂'.repeat(1300),
    });
    assert.ok(oversizedBody.length < 5000);
    assert.ok(Buffer.byteLength(oversizedBody, 'utf8') > 5000);
    const response = await submit({
      headers: { ...jsonHeaders, 'content-length': '1' },
      body: oversizedBody,
    });
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), { error: 'payload_too_large' });
  });

  await t.test('returns unavailable without configured notification providers', async () => {
    const response = await submit(
      {
        headers: jsonHeaders,
        body: { rating: 5, comment: 'A valid comment' },
      },
      { env: {} },
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'feedback_unavailable' });
  });

  await t.test('enforces the shared per-device quota and returns a clear error', async () => {
    const quota = createTestQuota(2);
    const requestOptions = {
      headers: {
        ...jsonHeaders,
        'x-real-ip': '203.0.113.10',
        'user-agent': 'Quota test browser',
      },
      body: {
        rating: 5,
        comment: 'A valid comment',
        platform: 'Linux',
        screen: '1440x900',
      },
    };

    const first = await submit({
      ...requestOptions,
      body: { ...requestOptions.body, localSubmissionCount: 0 },
    }, { deviceQuota: quota });
    const second = await submit({
      ...requestOptions,
      body: { ...requestOptions.body, localSubmissionCount: 1 },
    }, { deviceQuota: quota });
    const third = await submit({
      ...requestOptions,
      body: { ...requestOptions.body, localSubmissionCount: 0 },
    }, { deviceQuota: quota });

    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, used: 1, remaining: 1 });
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), { ok: true, used: 2, remaining: 0 });
    assert.equal(third.status, 429);
    assert.deepEqual(await third.json(), {
      error: 'device_limit_reached',
      used: 2,
      remaining: 0,
    });
  });

  await t.test('stores only safe pending review fields and sends moderation buttons', async () => {
    const feedbackStore = createTestFeedbackStore();
    let telegramPayload;
    const response = await submit(
      {
        headers: {
          ...jsonHeaders,
          'x-real-ip': '203.0.113.11',
          'user-agent': 'Private browser identifier',
        },
        body: { rating: 4, comment: 'Safe public comment', language: 'ar' },
      },
      {
        feedbackStore,
        deviceQuota: createTestQuota(2),
        fetchImpl: async (_url, options) => {
          telegramPayload = JSON.parse(options.body);
          return Response.json({ ok: true });
        },
      },
    );

    assert.equal(response.status, 200);
    assert.equal(feedbackStore.pending.size, 1);
    const [review] = feedbackStore.pending.values();
    assert.deepEqual(Object.keys(review).sort(), ['comment', 'createdAt', 'id', 'lang', 'rating']);
    assert.equal(review.rating, 4);
    assert.equal(review.comment, 'Safe public comment');
    assert.equal(review.lang, 'ar');
    assert.match(review.id, /^[0-9a-f-]{36}$/);
    assert.equal(Number.isNaN(Date.parse(review.createdAt)), false);
    assert.doesNotMatch(JSON.stringify(review), /203\.0\.113\.11|Private browser identifier/);
    assert.deepEqual(telegramPayload.reply_markup.inline_keyboard, [[
      { text: '✅ نشر في الموقع', callback_data: `approve:${review.id}` },
      { text: '🗑️ حذف', callback_data: `reject:${review.id}` },
    ]]);
  });

  await t.test('uses atomic Upstash REST quota commands and hashes device data', async () => {
    const counts = new Map();
    const commands = [];
    const keys = [];
    const quota = createUpstashDeviceQuota({
      url: 'https://example.upstash.io',
      token: 'test-upstash-token',
      fingerprintSecret: 'test-fingerprint-secret-with-at-least-32-bytes',
      fetchImpl: async (url, options) => {
        assert.equal(url, 'https://example.upstash.io');
        assert.equal(options.headers.Authorization, 'Bearer test-upstash-token');
        const [command, script, keyCount, legacyKey, stableKey, limit] = JSON.parse(options.body);
        assert.equal(command, 'EVAL');
        assert.equal(keyCount, '2');
        assert.match(legacyKey, /^feedback:device:v1:[a-f0-9]{64}$/);
        assert.match(stableKey, /^feedback:device:v2:[a-f0-9]{64}$/);
        assert.equal(legacyKey.includes('203.0.113.20'), false);
        assert.equal(stableKey.includes('203.0.113.20'), false);
        keys.push(`${legacyKey}|${stableKey}`);
        commands.push(script);

        if (script.includes("current >= limit")) {
          const current = Math.max(counts.get(legacyKey) ?? 0, counts.get(stableKey) ?? 0);
          if (current >= Number(limit)) {
            return Response.json({ result: [0, current] });
          }
          const updatedLegacy = (counts.get(legacyKey) ?? 0) + 1;
          const updatedStable = (counts.get(stableKey) ?? 0) + 1;
          counts.set(legacyKey, updatedLegacy);
          counts.set(stableKey, updatedStable);
          return Response.json({ result: [1, Math.max(updatedLegacy, updatedStable)] });
        }

        const releasedCounts = [legacyKey, stableKey].map((key) => {
          const current = counts.get(key) ?? 0;
          if (current <= 1) {
            counts.delete(key);
            return 0;
          }
          counts.set(key, current - 1);
          return current - 1;
        });
        return Response.json({ result: Math.max(...releasedCounts) });
      },
    });
    const fingerprintInput = {
      ip: '203.0.113.20',
      userAgent: 'Quota test browser',
      platform: 'Linux',
      screen: '1440x900',
    };

    const first = await quota.reserve(fingerprintInput);
    const second = await quota.reserve({
      ...fingerprintInput,
      platform: 'Changed platform',
      screen: '800x600',
    });
    const third = await quota.reserve(fingerprintInput);
    assert.equal(first.allowed, true);
    assert.equal(second.allowed, true);
    assert.equal(third.allowed, false);
    assert.equal(third.used, 2);
    assert.equal(new Set(keys.map((key) => key.split('|')[0])).size, 2);
    assert.equal(new Set(keys.map((key) => key.split('|')[1])).size, 1);
    await first.release();
    assert.equal(commands.length, 4);
    assert.equal(commands[3].includes('current <= 1'), true);

    const afterRelease = await quota.reserve(fingerprintInput);
    assert.equal(afterRelease.allowed, true);
    assert.equal(afterRelease.used, 2);
  });

  await t.test('reads quota status from Redis without consuming a submission', async () => {
    const device = {
      ip: '203.0.113.80',
      userAgent: 'Quota status browser',
      platform: 'Linux',
      screen: '1440x900',
    };
    const secret = 'test-fingerprint-secret-with-at-least-32-bytes';
    const legacyFingerprint = createHmac('sha256', secret)
      .update(JSON.stringify([device.ip, device.userAgent, device.platform, device.screen]))
      .digest('hex');
    const stableFingerprint = createHmac('sha256', secret)
      .update(JSON.stringify([device.ip, device.userAgent]))
      .digest('hex');
    const redisCommands = [];
    const quota = createUpstashDeviceQuota({
      url: 'https://example.upstash.io',
      token: 'test-upstash-token',
      fingerprintSecret: secret,
      fetchImpl: async (_url, options) => {
        const redisCommand = JSON.parse(options.body);
        redisCommands.push(redisCommand);
        return Response.json({
          result: redisCommand[1].endsWith(legacyFingerprint) ? '1' : '2',
        });
      },
    });

    assert.deepEqual(await quota.getStatus(device), { used: 2, remaining: 0 });
    assert.deepEqual(redisCommands.sort((left, right) => left[1].localeCompare(right[1])), [
      ['GET', `feedback:device:v1:${legacyFingerprint}`],
      ['GET', `feedback:device:v2:${stableFingerprint}`],
    ]);
  });

  await t.test('supports explicit unlimited HMAC fingerprints without changing ordinary devices', async () => {
    const device = {
      ip: '203.0.113.81',
      userAgent: 'Exempt test browser',
      platform: 'Linux',
      screen: '1440x900',
    };
    const secret = 'test-fingerprint-secret-with-at-least-32-bytes';
    const fingerprint = createHmac('sha256', secret)
      .update(JSON.stringify([device.ip, device.userAgent, device.platform, device.screen]))
      .digest('hex');
    let redisCalls = 0;
    const quota = createUpstashDeviceQuota({
      url: 'https://example.upstash.io',
      token: 'test-upstash-token',
      fingerprintSecret: secret,
      unlimitedDeviceHashes: fingerprint.toUpperCase(),
      fetchImpl: async () => {
        redisCalls += 1;
        throw new Error('Allowlisted device must not consume Redis quota.');
      },
    });

    assert.deepEqual(await quota.getStatus(device), { used: 0, remaining: 2 });
    const reservation = await quota.reserve(device);
    assert.equal(reservation.allowed, true);
    assert.equal(reservation.used, 0);
    assert.equal(reservation.remaining, 2);
    assert.equal(redisCalls, 0);
    assert.throws(() => createUpstashDeviceQuota({
      url: 'https://example.upstash.io',
      token: 'test-upstash-token',
      fingerprintSecret: secret,
      unlimitedDeviceHashes: 'not-a-hash',
    }), /64-character hexadecimal hashes/);
  });

  await t.test('serves the authoritative quota status without trusting client counters', async () => {
    let receivedDevice;
    const response = await handleFeedbackQuota(new Request('https://hasantechlab.com/api/feedback-quota', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-real-ip': '203.0.113.82',
        'user-agent': 'Quota status browser',
      },
      body: JSON.stringify({
        platform: 'Linux',
        screen: '1440x900',
        localSubmissionCount: 0,
      }),
    }), {
      deviceQuota: {
        async getStatus(device) {
          receivedDevice = device;
          return { used: 2, remaining: 0 };
        },
      },
      rateLimiter: () => ({ allowed: true, retryAfter: 0 }),
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(receivedDevice, {
      ip: '203.0.113.82',
      userAgent: 'Quota status browser',
      platform: 'Linux',
      screen: '1440x900',
    });
    assert.deepEqual(await response.json(), { used: 2, remaining: 0 });
  });

  await t.test('returns unavailable when the shared quota store is misconfigured', async () => {
    const response = await submit(
      {
        headers: jsonHeaders,
        body: { rating: 5, comment: 'A valid comment' },
      },
      {
        env: {
          TELEGRAM_BOT_TOKEN: testEnv.TELEGRAM_BOT_TOKEN,
          TELEGRAM_CHAT_ID: testEnv.TELEGRAM_CHAT_ID,
        },
        deviceQuota: undefined,
      },
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'quota_unavailable' });
  });

  await t.test('preserves rate limiting and permits requests after the window', async () => {
    let timestamp = 1000;
    const rateLimiter = createRateLimiter({
      limit: 2,
      windowMs: 60_000,
      now: () => timestamp,
    });
    const requestOptions = {
      headers: { ...jsonHeaders, 'x-real-ip': '203.0.113.30' },
      body: {
        rating: 5,
        comment: 'A valid comment',
      },
    };
    const dependencies = {
      rateLimiter,
      deviceQuota: createTestQuota(10),
    };

    assert.equal((await submit(requestOptions, dependencies)).status, 200);
    assert.equal((await submit(requestOptions, dependencies)).status, 200);
    const limited = await submit(requestOptions, dependencies);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '60');
    assert.deepEqual(await limited.json(), { error: 'rate_limited' });

    timestamp += 60_000;
    assert.equal((await submit(requestOptions, dependencies)).status, 200);
  });

  await t.test('sends context details to Telegram', async () => {
    let telegramMessage;
    let telegramPayload;
    const response = await submit(
      {
        headers: {
          ...jsonHeaders,
          'x-real-ip': '203.0.113.50',
          'user-agent': 'Feedback browser/9.1',
          'x-vercel-ip-city': 'San%20Francisco',
          'x-vercel-ip-country': 'US',
          'x-vercel-ip-timezone': 'America/Los_Angeles',
        },
        body: {
          rating: 5,
          comment: 'Great portfolio',
          pageUrl: 'https://hasantechlab.com/articles/demo?secret=discard#top',
          language: 'ar',
          timezone: 'Asia/Riyadh',
          screen: '390x844',
          platform: 'Android',
        },
      },
      {
        deviceQuota: createTestQuota(2),
        fetchImpl: async (url, options) => {
          assert.match(url, /api\.telegram\.org/);
          telegramPayload = JSON.parse(options.body);
          telegramMessage = telegramPayload.text;
          return Response.json({ ok: true });
        },
      },
    );

    assert.equal(response.status, 200);
    assert.match(telegramMessage, /Rating: ★★★★★ \(5\/5\)/);
    assert.match(telegramMessage, /Comment:\nGreat portfolio/);
    assert.match(telegramMessage, /Page URL: https:\/\/hasantechlab\.com\/articles\/demo/);
    assert.doesNotMatch(telegramMessage, /secret=discard|#top/);
    assert.match(telegramMessage, /Language: ar/);
    assert.match(telegramMessage, /Timezone: Asia\/Riyadh/);
    assert.match(telegramMessage, /Screen: 390x844/);
    assert.match(telegramMessage, /Platform: Android/);
    assert.match(telegramMessage, /User-Agent: Feedback browser\/9\.1/);
    assert.match(telegramMessage, /IP: 203\.0\.113\.50/);
    assert.match(telegramMessage, /Location: San Francisco, US/);
    assert.equal(telegramPayload.reply_markup.inline_keyboard[0].length, 2);
  });

  await t.test('sends a correctly encoded Gmail API message alongside Telegram', async () => {
    const requests = [];
    const env = {
      ...testEnv,
      GOOGLE_CLIENT_ID: 'test-client-id',
      GOOGLE_CLIENT_SECRET: 'test-client-secret',
      GOOGLE_REFRESH_TOKEN: 'test-refresh-token',
      FEEDBACK_NOTIFY_EMAIL: 'notifications@example.com',
    };
    const response = await submit(
      {
        headers: {
          ...jsonHeaders,
          'x-real-ip': '203.0.113.60',
          'user-agent': 'Gmail test browser',
        },
        body: {
          rating: 4,
          comment: 'Great! شكراً',
          pageUrl: 'https://hasantechlab.com/',
          language: 'en',
          timezone: 'Europe/Istanbul',
          screen: '390x844',
          platform: 'Android',
        },
      },
      {
        env,
        deviceQuota: createTestQuota(2),
        fetchImpl: async (url, options) => {
          requests.push({ url, options });
          if (url === 'https://oauth2.googleapis.com/token') {
            return Response.json({ access_token: 'test-access-token' });
          }
          if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send') {
            return Response.json({ id: 'test-message-id' });
          }
          if (url.includes('api.telegram.org')) return Response.json({ ok: true });
          throw new Error(`Unexpected notification URL: ${url}`);
        },
      },
    );

    assert.equal(response.status, 200);
    assert.equal(requests.length, 3);
    const tokenRequest = requests.find(({ url }) => url.includes('oauth2.googleapis.com'));
    assert.equal(new URLSearchParams(tokenRequest.options.body).get('client_id'), 'test-client-id');
    assert.equal(new URLSearchParams(tokenRequest.options.body).get('grant_type'), 'refresh_token');
    const gmailRequest = requests.find(({ url }) => url.includes('gmail.googleapis.com'));
    assert.equal(gmailRequest.options.headers.Authorization, 'Bearer test-access-token');
    const raw = JSON.parse(gmailRequest.options.body).raw;
    const decodedMessage = Buffer.from(raw, 'base64url').toString('utf8');
    assert.match(decodedMessage, /From: notifications@example\.com/);
    assert.match(decodedMessage, /To: notifications@example\.com/);
    assert.match(decodedMessage, /Subject: =\?UTF-8\?B\?/);
    assert.match(decodedMessage, /Content-Type: text\/plain; charset=UTF-8/);
    assert.match(decodedMessage, /Rating: ★★★★ \(4\/5\)/);
    assert.match(decodedMessage, /Great! شكراً/);
    assert.match(decodedMessage, /User-Agent: Gmail test browser/);
  });

  await t.test('logs Gmail OAuth failures while preserving Telegram delivery', async () => {
    const errors = [];
    const originalConsoleError = console.error;
    console.error = (...args) => errors.push(args);
    try {
      const response = await submit(
        {
          headers: jsonHeaders,
          body: { rating: 3, comment: 'Still send Telegram' },
        },
        {
          env: {
            ...testEnv,
            GOOGLE_CLIENT_ID: 'test-client-id',
            GOOGLE_CLIENT_SECRET: 'test-client-secret',
            GOOGLE_REFRESH_TOKEN: 'expired-refresh-token',
            FEEDBACK_NOTIFY_EMAIL: 'notifications@example.com',
          },
          deviceQuota: createTestQuota(2),
          fetchImpl: async (url) => {
            if (url === 'https://oauth2.googleapis.com/token') {
              return Response.json({
                error: 'invalid_grant',
                error_description: 'Refresh token expired',
              }, { status: 400 });
            }
            if (url.includes('api.telegram.org')) return Response.json({ ok: true });
            throw new Error(`Unexpected notification URL: ${url}`);
          },
        },
      );

      assert.equal(response.status, 200);
      assert.ok(errors.some((args) => (
        args[0] === '[feedback] Gmail OAuth token request failed'
        && args[1].status === 400
        && args[1].code === 'invalid_grant'
        && args[1].description === 'Refresh token expired'
      )));
    } finally {
      console.error = originalConsoleError;
    }
  });

  await t.test('releases the reserved device submission after both providers fail', async () => {
    const quota = createTestQuota(1);
    const requestOptions = {
      headers: { ...jsonHeaders, 'x-real-ip': '203.0.113.70' },
      body: { rating: 2, comment: 'Retry after provider outage' },
    };
    const failed = await submit(requestOptions, {
      deviceQuota: quota,
      fetchImpl: async () => Response.json({ ok: false }, { status: 500 }),
    });
    assert.equal(failed.status, 502);

    const retried = await submit(requestOptions, {
      deviceQuota: quota,
      fetchImpl: async () => Response.json({ ok: true }),
    });
    assert.equal(retried.status, 200);
  });
});

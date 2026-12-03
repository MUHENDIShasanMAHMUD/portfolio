import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleFeedback } from '../src/server/feedback.js';
import { createRateLimiter } from '../src/server/rate-limit.js';

const testEnv = {
  TELEGRAM_BOT_TOKEN: 'test-token-not-a-credential',
  TELEGRAM_CHAT_ID: 'test-chat-id',
};
let testClientAddress = 0;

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

  return new Request('https://hasantechlab.com/api/feedback', {
    method,
    headers: requestHeaders,
    body: requestBody,
  });
}

async function submit(options, dependencies = {}) {
  return handleFeedback(makeRequest(options), {
    env: testEnv,
    fetchImpl: async () => ({ ok: true }),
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

  await t.test('returns unavailable without server-side credentials', async () => {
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

  await t.test('rate limits excess requests and allows requests after the window', async () => {
    let timestamp = 1000;
    let notificationsSent = 0;
    const rateLimiter = createRateLimiter({
      limit: 2,
      windowMs: 60_000,
      now: () => timestamp,
    });
    const requestOptions = {
      headers: { ...jsonHeaders, 'x-real-ip': '203.0.113.10' },
      body: { rating: 5, comment: 'A valid comment' },
    };
    const dependencies = {
      rateLimiter,
      fetchImpl: async () => {
        notificationsSent += 1;
        return { ok: true };
      },
    };

    assert.equal((await submit(requestOptions, dependencies)).status, 200);
    assert.equal((await submit(requestOptions, dependencies)).status, 200);

    const limited = await submit(requestOptions, dependencies);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '60');
    assert.deepEqual(await limited.json(), { error: 'rate_limited' });
    assert.equal(notificationsSent, 2);

    timestamp += 60_000;
    assert.equal((await submit(requestOptions, dependencies)).status, 200);
    assert.equal(notificationsSent, 3);
  });

  await t.test('sends valid feedback and handles provider failures', async () => {
    let sentRequest;
    const success = await submit(
      {
        headers: jsonHeaders,
        body: { rating: 5, comment: '  Great portfolio  ' },
      },
      {
        fetchImpl: async (url, options) => {
          sentRequest = { url, options };
          return { ok: true };
        },
      },
    );

    assert.equal(success.status, 200);
    assert.deepEqual(await success.json(), { ok: true });
    assert.match(sentRequest.url, /api\.telegram\.org/);
    assert.deepEqual(JSON.parse(sentRequest.options.body), {
      chat_id: 'test-chat-id',
      text: 'New portfolio feedback\nRating: 5/5\nComment:\nGreat portfolio',
      disable_web_page_preview: true,
    });

    const maxLengthComment = await submit({
      headers: jsonHeaders,
      body: { rating: 1, comment: 'x'.repeat(1000) },
    });
    assert.equal(maxLengthComment.status, 200);

    const providerFailure = await submit(
      {
        headers: jsonHeaders,
        body: { rating: 3, comment: 'Could be better' },
      },
      { fetchImpl: async () => ({ ok: false }) },
    );
    assert.equal(providerFailure.status, 502);

    const networkFailure = await submit(
      {
        headers: jsonHeaders,
        body: { rating: 3, comment: 'Could be better' },
      },
      {
        fetchImpl: async () => {
          throw new Error('simulated network failure');
        },
      },
    );
    assert.equal(networkFailure.status, 502);
  });
});

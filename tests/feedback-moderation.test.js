import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleFeedbackGet } from '../src/server/feedback.js';
import { handleFeedbackModerate } from '../src/server/feedback-moderate.js';
import { createFeedbackStore } from '../src/server/feedback-store.js';

const secret = 'test-telegram-webhook-secret';
const env = {
  TELEGRAM_WEBHOOK_SECRET: secret,
  TELEGRAM_BOT_TOKEN: 'test-telegram-token',
};
const reviewId = 'c88e7e80-a916-4b89-99f5-123456789abc';
const review = {
  id: reviewId,
  rating: 5,
  comment: 'A helpful review',
  lang: 'en',
  createdAt: '2026-12-01T10:00:00.000Z',
};

function makeModerationRequest(data, headers = {}) {
  return new Request('https://hasantechlab.com/api/feedback-moderate', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': secret,
      ...headers,
    },
    body: JSON.stringify({
      callback_query: {
        id: 'callback-id',
        data,
        message: {
          chat: { id: 12345 },
          message_id: 67,
          text: 'New rating: Great',
        },
      },
    }),
  });
}

function telegramFetch(calls) {
  return async (url, options) => {
    calls.push({
      method: url.split('/').pop(),
      body: JSON.parse(options.body),
    });
    return Response.json({ ok: true });
  };
}

test('moderation validates the Telegram webhook secret before processing callbacks', async () => {
  let processed = false;
  const response = await handleFeedbackModerate(
    makeModerationRequest(`approve:${reviewId}`, {
      'x-telegram-bot-api-secret-token': 'wrong-secret',
    }),
    {
      env,
      feedbackStore: {
        async approve() {
          processed = true;
          return review;
        },
      },
      fetchImpl: async () => Response.json({ ok: true }),
    },
  );

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'unauthorized' });
  assert.equal(processed, false);
});

test('approval publishes the pending review and removes Telegram buttons', async () => {
  const calls = [];
  let approvedId;
  const response = await handleFeedbackModerate(makeModerationRequest(`approve:${reviewId}`), {
    env,
    feedbackStore: {
      async approve(id) {
        approvedId = id;
        return review;
      },
    },
    fetchImpl: telegramFetch(calls),
  });

  assert.equal(response.status, 200);
  assert.equal(approvedId, reviewId);
  assert.deepEqual(calls.map(({ method }) => method), ['answerCallbackQuery', 'editMessageText']);
  assert.deepEqual(calls[0].body, { callback_query_id: 'callback-id' });
  assert.equal(calls[1].body.chat_id, 12345);
  assert.equal(calls[1].body.message_id, 67);
  assert.match(calls[1].body.text, /✅ تم نشر التقييم في الموقع/);
  assert.deepEqual(calls[1].body.reply_markup, { inline_keyboard: [] });
});

test('approval of an expired or processed review answers the callback without editing', async () => {
  const calls = [];
  const response = await handleFeedbackModerate(makeModerationRequest(`approve:${reviewId}`), {
    env,
    feedbackStore: { async approve() { return null; } },
    fetchImpl: telegramFetch(calls),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, processed: false });
  assert.deepEqual(calls.map(({ method }) => method), ['answerCallbackQuery']);
  assert.match(calls[0].body.text, /انتهت صلاحيته/);
});

test('rejection deletes the review and confirms it in Telegram', async () => {
  const calls = [];
  let rejectedId;
  const response = await handleFeedbackModerate(makeModerationRequest(`reject:${reviewId}`), {
    env,
    feedbackStore: {
      async reject(id) {
        rejectedId = id;
        return true;
      },
    },
    fetchImpl: telegramFetch(calls),
  });

  assert.equal(response.status, 200);
  assert.equal(rejectedId, reviewId);
  assert.deepEqual(calls.map(({ method }) => method), ['answerCallbackQuery', 'editMessageText']);
  assert.match(calls[1].body.text, /🗑️ تم تجاهل التقييم/);
  assert.deepEqual(calls[1].body.reply_markup, { inline_keyboard: [] });
});

test('pending reviews are stored with a 30-day TTL and safe fields only', async () => {
  let redisCommand;
  const store = createFeedbackStore({
    url: 'https://example.upstash.io',
    token: 'test-upstash-token',
    fetchImpl: async (_url, options) => {
      redisCommand = JSON.parse(options.body);
      return Response.json({ result: 'OK' });
    },
  });

  await store.savePending({ ...review, ip: '203.0.113.1', userAgent: 'private' });
  assert.equal(redisCommand[0], 'SET');
  assert.equal(redisCommand[1], `feedback:pending:${reviewId}`);
  assert.deepEqual(JSON.parse(redisCommand[2]), review);
  assert.deepEqual(redisCommand.slice(3), ['EX', '2592000']);
});

test('approval atomically appends, trims, updates statistics, and deletes pending data', async () => {
  let redisCommand;
  const store = createFeedbackStore({
    url: 'https://example.upstash.io',
    token: 'test-upstash-token',
    fetchImpl: async (_url, options) => {
      redisCommand = JSON.parse(options.body);
      return Response.json({ result: JSON.stringify(review) });
    },
  });

  assert.deepEqual(await store.approve(reviewId), review);
  assert.equal(redisCommand[0], 'EVAL');
  assert.equal(redisCommand[2], '1');
  assert.equal(redisCommand[3], `feedback:pending:${reviewId}`);
  assert.match(redisCommand[1], /redis\.call\('LPUSH', 'feedback:approved'/);
  assert.match(redisCommand[1], /redis\.call\('LTRIM', 'feedback:approved', 0, 19\)/);
  assert.match(redisCommand[1], /redis\.call\('HINCRBY', 'feedback:stats', 'count', 1\)/);
  assert.match(redisCommand[1], /redis\.call\('HINCRBY', 'feedback:stats', 'sum', decoded\.rating\)/);
  assert.match(redisCommand[1], /redis\.call\('DEL', KEYS\[1\]\)/);
});

test('public feedback calculates the average and exposes only safe review fields', async () => {
  const redisCalls = [];
  const storedReviews = Array.from({ length: 10 }, (_, index) => ({
    ...review,
    id: `review-${index}`,
    rating: 5,
    comment: `Review ${index}`,
    ip: '203.0.113.1',
    userAgent: 'private browser',
  }));
  const publicReviews = storedReviews.map(({ id, rating, comment, lang, createdAt }) => ({
    id,
    rating,
    comment,
    lang,
    createdAt,
  }));
  const store = createFeedbackStore({
    url: 'https://example.upstash.io',
    token: 'test-upstash-token',
    fetchImpl: async (_url, options) => {
      const command = JSON.parse(options.body);
      redisCalls.push(command);
      if (command[0] === 'HGET' && command[2] === 'count') {
        return Response.json({ result: '10' });
      }
      if (command[0] === 'HGET' && command[2] === 'sum') {
        return Response.json({ result: '50' });
      }
      if (command[0] === 'LRANGE') {
        return Response.json({ result: storedReviews.map((stored) => JSON.stringify(stored)) });
      }
      throw new Error(`Unexpected Redis command: ${command[0]}`);
    },
  });
  const response = await handleFeedbackGet(
    new Request('https://hasantechlab.com/api/feedback'),
    { feedbackStore: store },
  );

  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get('cache-control'),
    'public, s-maxage=60, stale-while-revalidate=300',
  );
  assert.deepEqual(await response.json(), {
    average: 5,
    count: 10,
    reviews: publicReviews,
  });
  assert.deepEqual(redisCalls.find((command) => command[0] === 'LRANGE'), [
    'LRANGE', 'feedback:approved', '0', '19',
  ]);
});

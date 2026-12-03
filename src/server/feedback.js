import { env as processEnv } from 'node:process';
import { createRateLimiter } from './rate-limit.js';

const MAX_COMMENT_LENGTH = 1000;
const MAX_BODY_BYTES = 5000;
const feedbackRateLimiter = createRateLimiter();

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

export async function handleFeedback(
  request,
  {
    env = processEnv,
    fetchImpl = globalThis.fetch,
    rateLimiter = feedbackRateLimiter,
  } = {},
) {
  if (request.method !== 'POST') {
    return jsonResponse(405, { error: 'method_not_allowed' });
  }

  const contentType = (request.headers.get('content-type') ?? '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
  if (contentType !== 'application/json') {
    return jsonResponse(415, { error: 'unsupported_media_type' });
  }

  const realIp = request.headers.get('x-real-ip')?.trim();
  const forwardedIp = request.headers.get('x-forwarded-for')
    ?.split(',')
    .map((address) => address.trim())
    .filter(Boolean)
    .at(-1);
  const clientKey = realIp || forwardedIp || 'unknown';
  const rateLimit = rateLimiter(clientKey);
  if (!rateLimit.allowed) {
    const response = jsonResponse(429, { error: 'rate_limited' });
    response.headers.set('Retry-After', String(rateLimit.retryAfter));
    return response;
  }

  let rawBody;
  try {
    rawBody = await request.text();
  } catch {
    return jsonResponse(400, { error: 'invalid_body' });
  }

  if (Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
    return jsonResponse(413, { error: 'payload_too_large' });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return jsonResponse(400, { error: 'invalid_json' });
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return jsonResponse(400, { error: 'invalid_payload' });
  }

  const { rating, comment } = payload;
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return jsonResponse(400, { error: 'invalid_rating' });
  }
  if (typeof comment !== 'string' || !comment.trim()) {
    return jsonResponse(400, { error: 'invalid_comment' });
  }

  const trimmedComment = comment.trim();
  if (trimmedComment.length > MAX_COMMENT_LENGTH) {
    return jsonResponse(400, { error: 'comment_too_long' });
  }

  const botToken = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;
  if (!botToken || !chatId) {
    console.error('Feedback notification is not configured.');
    return jsonResponse(503, { error: 'feedback_unavailable' });
  }

  const text = `New portfolio feedback\nRating: ${rating}/5\nComment:\n${trimmedComment}`;

  try {
    const telegramResponse = await fetchImpl(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(8000),
      },
    );

    if (!telegramResponse.ok) {
      console.error('Feedback notification provider returned an unsuccessful response.');
      return jsonResponse(502, { error: 'notification_failed' });
    }
  } catch {
    console.error('Feedback notification request failed.');
    return jsonResponse(502, { error: 'notification_failed' });
  }

  return jsonResponse(200, { ok: true });
}

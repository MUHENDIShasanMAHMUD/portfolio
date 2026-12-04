import { env as processEnv } from 'node:process';
import { createUpstashDeviceQuota } from './device-quota.js';
import { createFeedbackReview, createFeedbackStore } from './feedback-store.js';
import { createRateLimiter } from './rate-limit.js';

const MAX_COMMENT_LENGTH = 1000;
const MAX_BODY_BYTES = 5000;
const MAX_QUOTA_BODY_BYTES = 1000;
const feedbackRateLimiter = createRateLimiter();
const feedbackQuotaRateLimiter = createRateLimiter({ limit: 30, windowMs: 15 * 60 * 1000 });
const GMAIL_ENV_KEYS = [
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_REFRESH_TOKEN',
  'FEEDBACK_NOTIFY_EMAIL',
];

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

function cleanText(value, maxLength = 500) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLength)
    : '';
}

function getClientIp(request) {
  const realIp = request.headers.get('x-real-ip')?.trim();
  const forwardedIp = request.headers.get('x-forwarded-for')
    ?.split(',')
    .map((address) => address.trim())
    .filter(Boolean)[0];
  return realIp || forwardedIp || '';
}

function safePageUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    url.search = '';
    url.hash = '';
    return url.toString().slice(0, 500);
  } catch {
    return '';
  }
}

function getLocation(request) {
  const readLocationHeader = (name) => {
    const rawValue = cleanText(request.headers.get(name), 150);
    if (!rawValue) return '';
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  };

  const parts = [
    readLocationHeader('x-vercel-ip-city'),
    readLocationHeader('x-vercel-ip-country-region'),
    readLocationHeader('x-vercel-ip-country'),
  ].filter(Boolean);
  const latitude = readLocationHeader('x-vercel-ip-latitude');
  const longitude = readLocationHeader('x-vercel-ip-longitude');
  if (latitude && longitude) parts.push(`${latitude}, ${longitude}`);
  return parts.join(', ');
}

function getRequestContext(request, payload) {
  const screen = cleanText(payload.screen, 40);
  return {
    pageUrl: safePageUrl(payload.pageUrl),
    language: cleanText(payload.language, 40)
      || cleanText(request.headers.get('accept-language'), 100),
    timezone: cleanText(payload.timezone, 100)
      || cleanText(request.headers.get('x-vercel-ip-timezone'), 100),
    screen,
    platform: cleanText(payload.platform, 120),
    userAgent: cleanText(request.headers.get('user-agent'), 1000),
    ip: cleanText(getClientIp(request), 128),
    location: getLocation(request),
  };
}

function getDeviceQuotaInput(request, payload) {
  return {
    ip: cleanText(getClientIp(request), 128),
    userAgent: cleanText(request.headers.get('user-agent'), 1000),
    platform: cleanText(payload.platform, 120),
    screen: cleanText(payload.screen, 40),
  };
}

function createFeedbackDeviceQuota(env, fetchImpl) {
  return createUpstashDeviceQuota({
    url: env.UPSTASH_REDIS_REST_URL,
    token: env.UPSTASH_REDIS_REST_TOKEN,
    fingerprintSecret: env.FEEDBACK_FINGERPRINT_SECRET,
    unlimitedDeviceHashes: env.UNLIMITED_DEVICE_HASHES,
    fetchImpl,
    limit: 2,
  });
}

function formatNotification(rating, comment, context) {
  return [
    `Rating: ${'★'.repeat(rating)} (${rating}/5)`,
    'Comment:',
    comment,
    '',
    'Request context:',
    `Page URL: ${context.pageUrl || 'Unavailable'}`,
    `Language: ${context.language || 'Unavailable'}`,
    `Timezone: ${context.timezone || 'Unavailable'}`,
    `Screen: ${context.screen || 'Unavailable'}`,
    `Platform: ${context.platform || 'Unavailable'}`,
    `User-Agent: ${context.userAgent || 'Unavailable'}`,
    `IP: ${context.ip || 'Unavailable'}`,
    `Location: ${context.location || 'Unavailable'}`,
  ].join('\n');
}

function getProviderError(payload) {
  const error = payload?.error;
  if (typeof error === 'string') {
    return {
      code: cleanText(error, 120),
      description: cleanText(payload.error_description, 300),
    };
  }
  if (error && typeof error === 'object') {
    return {
      code: cleanText(error.status ?? error.code, 120),
      description: cleanText(error.message, 300),
    };
  }
  return {
    code: '',
    description: cleanText(payload?.error_description ?? payload?.description ?? payload?.message, 300),
  };
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function sendTelegram({ fetchImpl, token, chatId, message, reviewId }) {
  try {
    const response = await fetchImpl(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: message,
          disable_web_page_preview: true,
          reply_markup: {
            inline_keyboard: [[
              { text: '✅ نشر في الموقع', callback_data: `approve:${reviewId}` },
              { text: '🗑️ حذف', callback_data: `reject:${reviewId}` },
            ]],
          },
        }),
        signal: AbortSignal.timeout(8000),
      },
    );
    const payload = await readJson(response);
    if (!response.ok || payload?.ok !== true) {
      const details = getProviderError(payload);
      console.error('[feedback] Telegram notification failed', {
        status: response.status,
        ...details,
      });
      return false;
    }
    return true;
  } catch (error) {
    console.error('[feedback] Telegram request failed:', cleanText(error?.message, 300));
    return false;
  }
}

function isValidEmailAddress(value) {
  return value.length <= 320
    && /^[^\s@<>(),;:]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(value);
}

async function sendGmail({ fetchImpl, config, message, rating }) {
  let tokenResponse;
  let tokenPayload;
  try {
    tokenResponse = await fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        refresh_token: config.refreshToken,
        grant_type: 'refresh_token',
      }),
      signal: AbortSignal.timeout(8000),
    });
    tokenPayload = await readJson(tokenResponse);
  } catch (error) {
    console.error('[feedback] Gmail OAuth token request failed:', cleanText(error?.message, 300));
    return false;
  }

  if (
    !tokenResponse.ok
    || typeof tokenPayload?.access_token !== 'string'
    || !tokenPayload.access_token.trim()
  ) {
    console.error('[feedback] Gmail OAuth token request failed', {
      status: tokenResponse.status,
      ...getProviderError(tokenPayload),
    });
    return false;
  }

  const subject = `HasanTechLab feedback (${rating}/5)`;
  const encodedSubject = Buffer.from(subject, 'utf8').toString('base64');
  const rawMessage = [
    `From: ${config.recipient}`,
    `To: ${config.recipient}`,
    `Subject: =?UTF-8?B?${encodedSubject}?=`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    message,
  ].join('\r\n');

  try {
    const response = await fetchImpl(
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenPayload.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          raw: Buffer.from(rawMessage, 'utf8').toString('base64url'),
        }),
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!response.ok) {
      const details = getProviderError(await readJson(response));
      console.error('[feedback] Gmail message send failed', {
        status: response.status,
        ...details,
      });
      return false;
    }
    return true;
  } catch (error) {
    console.error('[feedback] Gmail message request failed:', cleanText(error?.message, 300));
    return false;
  }
}

function getGmailConfig(env) {
  const values = Object.fromEntries(
    GMAIL_ENV_KEYS.map((key) => [key, cleanText(env[key], 500)]),
  );
  const missing = GMAIL_ENV_KEYS.filter((key) => !values[key]);
  if (missing.length === GMAIL_ENV_KEYS.length) return null;
  if (missing.length) {
    console.warn('[feedback] Gmail notification is not configured; missing:', missing.join(', '));
    return null;
  }
  if (!isValidEmailAddress(values.FEEDBACK_NOTIFY_EMAIL)) {
    console.error('[feedback] FEEDBACK_NOTIFY_EMAIL is not a valid single email address.');
    return null;
  }

  return {
    clientId: values.GOOGLE_CLIENT_ID,
    clientSecret: values.GOOGLE_CLIENT_SECRET,
    refreshToken: values.GOOGLE_REFRESH_TOKEN,
    recipient: values.FEEDBACK_NOTIFY_EMAIL,
  };
}

export async function handleFeedback(
  request,
  {
    env = processEnv,
    fetchImpl = globalThis.fetch,
    rateLimiter = feedbackRateLimiter,
    deviceQuota,
    feedbackStore,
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

  const ip = getClientIp(request);
  const clientKey = ip || 'unknown';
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

  const telegramToken = cleanText(env.TELEGRAM_BOT_TOKEN, 500);
  const telegramChatId = cleanText(env.TELEGRAM_CHAT_ID, 100);
  const hasTelegramConfig = Boolean(telegramToken && telegramChatId);
  const partialTelegramConfig = Boolean(telegramToken) !== Boolean(telegramChatId);
  if (partialTelegramConfig) {
    console.warn('[feedback] Telegram notification is not configured; both Telegram variables are required.');
  }
  const gmailConfig = getGmailConfig(env);
  if (!hasTelegramConfig) {
    console.error('[feedback] Telegram moderation is not configured.');
    return jsonResponse(503, { error: 'feedback_unavailable' });
  }

  let store = feedbackStore;
  if (!store) {
    try {
      store = createFeedbackStore({
        url: env.UPSTASH_REDIS_REST_URL,
        token: env.UPSTASH_REDIS_REST_TOKEN,
        fetchImpl,
      });
    } catch (error) {
      console.error('[feedback] Feedback storage is unavailable:', cleanText(error?.message, 300));
      return jsonResponse(503, { error: 'feedback_unavailable' });
    }
  }

  let quota = deviceQuota;
  if (!quota) {
    try {
      quota = createFeedbackDeviceQuota(env, fetchImpl);
    } catch (error) {
      console.error('[feedback] Shared device quota is unavailable:', cleanText(error?.message, 300));
      return jsonResponse(503, { error: 'quota_unavailable' });
    }
  }

  const context = getRequestContext(request, payload);
  const quotaInput = getDeviceQuotaInput(request, payload);
  let reservation;
  try {
    reservation = await quota.reserve(quotaInput);
  } catch (error) {
    console.error('[feedback] Shared device quota request failed:', cleanText(error?.message, 300));
    return jsonResponse(503, { error: 'quota_unavailable' });
  }

  if (!reservation.allowed) {
    return jsonResponse(429, {
      error: 'device_limit_reached',
      used: reservation.used,
      remaining: 0,
    });
  }

  const review = createFeedbackReview({
    rating,
    comment: trimmedComment,
    lang: payload.language,
  });
  try {
    await store.savePending(review);
  } catch (error) {
    console.error('[feedback] Failed to save pending feedback:', cleanText(error?.message, 300));
    try {
      await reservation.release();
    } catch (releaseError) {
      console.error('[feedback] Failed to release device quota after storage failure:', cleanText(releaseError?.message, 300));
    }
    return jsonResponse(503, { error: 'feedback_unavailable' });
  }

  const message = formatNotification(rating, trimmedComment, context);
  const notifications = [];
  if (hasTelegramConfig) {
    notifications.push(sendTelegram({
      fetchImpl,
      token: telegramToken,
      chatId: telegramChatId,
      message,
      reviewId: review.id,
    }));
  }
  if (gmailConfig) {
    notifications.push(sendGmail({
      fetchImpl,
      config: gmailConfig,
      message,
      rating,
    }));
  }

  const results = await Promise.all(notifications);
  if (!results[0]) {
    try {
      await store.reject(review.id);
    } catch (error) {
      console.error('[feedback] Failed to remove unnotified pending feedback:', cleanText(error?.message, 300));
    }
    try {
      await reservation.release();
    } catch (error) {
      console.error('[feedback] Failed to release device quota after notification failure:', cleanText(error?.message, 300));
    }
    return jsonResponse(502, { error: 'notification_failed' });
  }

  return jsonResponse(200, {
    ok: true,
    used: reservation.used,
    remaining: reservation.remaining,
  });
}

export async function handleFeedbackQuota(
  request,
  {
    env = processEnv,
    fetchImpl = globalThis.fetch,
    rateLimiter = feedbackQuotaRateLimiter,
    deviceQuota,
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

  const rateLimit = rateLimiter(getClientIp(request) || 'unknown');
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
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_QUOTA_BODY_BYTES) {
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

  let quota = deviceQuota;
  if (!quota) {
    try {
      quota = createFeedbackDeviceQuota(env, fetchImpl);
    } catch (error) {
      console.error('[feedback] Shared device quota is unavailable:', cleanText(error?.message, 300));
      return jsonResponse(503, { error: 'quota_unavailable' });
    }
  }

  try {
    const status = await quota.getStatus(getDeviceQuotaInput(request, payload));
    return jsonResponse(200, status);
  } catch (error) {
    console.error('[feedback] Shared device quota status request failed:', cleanText(error?.message, 300));
    return jsonResponse(503, { error: 'quota_unavailable' });
  }
}

export async function handleFeedbackGet(
  request,
  {
    env = processEnv,
    fetchImpl = globalThis.fetch,
    feedbackStore,
  } = {},
) {
  if (request.method !== 'GET') {
    return jsonResponse(405, { error: 'method_not_allowed' });
  }

  let store = feedbackStore;
  if (!store) {
    try {
      store = createFeedbackStore({
        url: env.UPSTASH_REDIS_REST_URL,
        token: env.UPSTASH_REDIS_REST_TOKEN,
        fetchImpl,
      });
    } catch (error) {
      console.error('[feedback] Feedback storage is unavailable:', cleanText(error?.message, 300));
      return jsonResponse(503, { error: 'feedback_unavailable' });
    }
  }

  try {
    const feedback = await store.getPublicFeedback();
    return new Response(JSON.stringify(feedback), {
      status: 200,
      headers: {
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
        'Content-Type': 'application/json; charset=utf-8',
      },
    });
  } catch (error) {
    console.error('[feedback] Failed to read public feedback:', cleanText(error?.message, 300));
    return jsonResponse(503, { error: 'feedback_unavailable' });
  }
}

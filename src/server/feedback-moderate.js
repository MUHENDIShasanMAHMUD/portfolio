import { env as processEnv } from 'node:process';
import { createFeedbackStore } from './feedback-store.js';

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

async function telegramRequest({ fetchImpl, token, method, body }) {
  const response = await fetchImpl(
    `https://api.telegram.org/bot${token}/${method}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    },
  );
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Telegram returned invalid JSON.');
  }
  if (!response.ok || payload?.ok !== true) {
    throw new Error(`Telegram request failed (HTTP ${response.status}).`);
  }
}

function callbackText(message, confirmation) {
  const original = typeof message.text === 'string' ? message.text.slice(0, 3500) : '';
  return `${original}${original ? '\n\n' : ''}${confirmation}`;
}

async function acknowledge({ fetchImpl, token, callbackId, message, confirmation }) {
  await telegramRequest({
    fetchImpl,
    token,
    method: 'answerCallbackQuery',
    body: { callback_query_id: callbackId },
  });
  await telegramRequest({
    fetchImpl,
    token,
    method: 'editMessageText',
    body: {
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: callbackText(message, confirmation),
      reply_markup: { inline_keyboard: [] },
    },
  });
}

export async function handleFeedbackModerate(
  request,
  {
    env = processEnv,
    fetchImpl = globalThis.fetch,
    feedbackStore,
  } = {},
) {
  if (request.method !== 'POST') {
    return jsonResponse(405, { error: 'method_not_allowed' });
  }
  const expectedSecret = env.TELEGRAM_WEBHOOK_SECRET;
  if (
    typeof expectedSecret !== 'string'
    || !expectedSecret
    || request.headers.get('x-telegram-bot-api-secret-token') !== expectedSecret
  ) {
    return jsonResponse(401, { error: 'unauthorized' });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: 'invalid_json' });
  }
  const callback = body?.callback_query;
  const callbackId = callback?.id;
  const data = callback?.data;
  const message = callback?.message;
  const match = typeof data === 'string' ? /^(approve|reject):([0-9a-f-]{36})$/i.exec(data) : null;
  if (
    !match
    || typeof callbackId !== 'string'
    || !message?.chat
    || (typeof message.chat.id !== 'string' && typeof message.chat.id !== 'number')
    || !Number.isInteger(message.message_id)
  ) {
    return jsonResponse(400, { error: 'invalid_callback' });
  }

  let store = feedbackStore;
  if (!store) {
    try {
      store = createFeedbackStore({
        url: env.UPSTASH_REDIS_REST_URL,
        token: env.UPSTASH_REDIS_REST_TOKEN,
        fetchImpl,
      });
    } catch {
      return jsonResponse(503, { error: 'feedback_unavailable' });
    }
  }
  const [, action, matchedId] = match;
  const id = matchedId.toLowerCase();
  const token = env.TELEGRAM_BOT_TOKEN;
  if (typeof token !== 'string' || !token) {
    return jsonResponse(503, { error: 'feedback_unavailable' });
  }

  try {
    if (action.toLowerCase() === 'approve') {
      const review = await store.approve(id);
      if (!review) {
        await telegramRequest({
          fetchImpl,
          token,
          method: 'answerCallbackQuery',
          body: {
            callback_query_id: callbackId,
            text: 'هذا التقييم عولج مسبقاً أو انتهت صلاحيته.',
            show_alert: false,
          },
        });
        return jsonResponse(200, { ok: true, processed: false });
      }
      await acknowledge({
        fetchImpl,
        token,
        callbackId,
        message,
        confirmation: '✅ تم نشر التقييم في الموقع',
      });
      return jsonResponse(200, { ok: true, processed: true });
    }

    await store.reject(id);
    await acknowledge({
      fetchImpl,
      token,
      callbackId,
      message,
      confirmation: '🗑️ تم تجاهل التقييم',
    });
    return jsonResponse(200, { ok: true, processed: true });
  } catch {
    console.error('[feedback] Moderation request failed.');
    return jsonResponse(502, { error: 'moderation_failed' });
  }
}

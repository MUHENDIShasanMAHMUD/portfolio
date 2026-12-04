import { handleFeedback, handleFeedbackGet } from '../../server/feedback.js';

export const prerender = false;

export function POST({ request }) {
  return handleFeedback(request);
}

export function GET({ request }) {
  return handleFeedbackGet(request);
}

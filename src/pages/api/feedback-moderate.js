import { handleFeedbackModerate } from '../../server/feedback-moderate.js';

export const prerender = false;

export function POST({ request }) {
  return handleFeedbackModerate(request);
}

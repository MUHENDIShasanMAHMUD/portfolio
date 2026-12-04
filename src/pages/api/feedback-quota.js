import { handleFeedbackQuota } from '../../server/feedback.js';

export const prerender = false;

export function POST({ request }) {
  return handleFeedbackQuota(request);
}

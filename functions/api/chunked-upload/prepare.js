// @ts-check
import { emitOperationalEvent } from '../../utils/operational-events.js';
import { getOwnerId } from '../../utils/upload-task.js';
import { checkAuthentication } from '../../utils/auth.js';
import { prepareTelegramPart } from '../../utils/telegram-permit.js';
import { observeUploadRequest } from '../../utils/upload-metrics.js';

export const onRequestPost = observeUploadRequest('prepare', async (context, timing) => {
  const auth = await checkAuthentication(context);
  const owner = auth?.authenticated && getOwnerId(auth);
  if (!owner) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const input = await context.request.json().catch(() => null);
  if (!input) return Response.json({ error: 'Invalid JSON' }, { status: 400 });
  timing.backend = 'telegram';
  try {
    return await prepareTelegramPart(context.env, owner, input);
  } catch {
    emitOperationalEvent('d1_unavailable', 'chunk_prepare');
    return Response.json({ code: 'D1_UNAVAILABLE', retryable: true }, {
      status: 503, headers: { 'Retry-After': '3' },
    });
  }
});

import type { Deps } from '../app/deps';
import { logger } from '../infra/logger';
import type { ProviderEvent } from '../infra/provider/types';
import { processProviderEvent } from '../modules/payment/webhook.service';

/**
 * The provider's webhook endpoint. Anything but 200 makes the provider send the event again later, so an event we
 * cannot apply yet, or a failure, answers 500. (Signature checking happens in the HTTP adapter, not here.)
 */
export async function handleProviderWebhook(deps: Deps, event: ProviderEvent): Promise<{ status: 200 | 500; body: Record<string, unknown> }> {
  try {
    const result = await processProviderEvent(deps, event);
    return { status: 200, body: { result } };
  } catch (err) {
    logger.warn('webhook not applied; the provider will retry', { eventId: event.id, type: event.type, error: String(err) });
    return { status: 500, body: { error: (err as Error).name } };
  }
}

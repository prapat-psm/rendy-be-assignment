import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import { logger } from '../../infra/logger';
import type { ProviderEvent } from '../../infra/provider/types';
import { applyPaymentIntent, applyRefund, isRefundBooked } from './ledger.repository';
import { isOutsideRefund } from './refund-origin';
import { reconcileAfterSettlement } from './settlement.service';

/** The event cannot be applied yet; answer with an error so the provider sends it again. */
export class RetryLaterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryLaterError';
  }
}

export type WebhookOutcome = 'processed' | 'duplicate' | 'ignored';

/**
 * One transaction per event, deduplicated by event id. Events arrive late, twice and in any order; every handler is
 * written for that. Money that moves on a settled booking is squared up with the settlement afterwards.
 */
export async function processProviderEvent(deps: Deps, event: ProviderEvent): Promise<WebhookOutcome> {
  const object = event.data.object;
  // A refund made outside the app carries the fee the provider returned; that is a network call, so it is read before the transaction.
  const outsideFee =
    object.object === 'refund' && isOutsideRefund(object.metadata) && !(await isRefundBooked(deps.pool, object.id))
      ? await deps.provider.refundFeeReturned(object.id)
      : undefined;

  let movedOn: string | null = null;
  const outcome = await withTransaction(deps.pool, async (tx): Promise<WebhookOutcome> => {
    const fresh = await tx.query('INSERT INTO provider_events (event_id, type, processed_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [
      event.id,
      event.type,
      deps.clock.now(),
    ]);
    if (!fresh.rowCount) return 'duplicate';

    if (object.object === 'payment_intent') {
      const applied = await applyPaymentIntent(tx, object, event.created);
      if (!applied) return 'ignored';
      if (applied.inserted.length) movedOn = applied.bookingId;
      return 'processed';
    }

    const applied = await applyRefund(tx, deps, object, event.created, outsideFee);
    switch (applied.status) {
      case 'applied':
        if (applied.inserted.length) movedOn = applied.bookingId;
        return 'processed';
      case 'capture_pending':
        throw new RetryLaterError(`refund ${object.id} arrived before its capture`);
      case 'parent_missing':
        logger.warn('refund for an unknown payment intent', { refundId: object.id, intentId: object.paymentIntentId });
        return 'ignored';
      case 'ignored':
        return 'ignored';
    }
  });

  if (movedOn) await reconcileAfterSettlement(deps, movedOn);
  return outcome;
}

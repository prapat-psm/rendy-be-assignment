import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import { logger } from '../../infra/logger';
import type { BusMessage } from '../../infra/outbox/bus';
import type { BookingEventPayload } from '../../shared/events';
import { syncPendingDeposits } from './deposit-sync';
import { applyPaymentIntent } from './ledger.repository';

const CONSUMER = 'payment.release-holds-on-cancel';

/**
 * A cancelled booking keeps no deposit: every hold still on the renter's card is released. Paid rent on a cancelled
 * booking is refunded by support for now.
 */
export async function releaseHoldsOnCancel(deps: Deps, message: BusMessage): Promise<void> {
  const { bookingId } = message.payload as BookingEventPayload;
  const seen = await deps.pool.query('SELECT 1 FROM processed_messages WHERE consumer = $1 AND message_id = $2', [CONSUMER, message.id]);
  if (seen.rowCount) return;

  for (const charge of await syncPendingDeposits(deps, bookingId)) {
    if (charge.purpose !== 'DEPOSIT' || charge.status !== 'requires_capture') continue;
    const pi = await deps.provider.cancelPaymentIntent({ intentId: charge.intentId });
    await withTransaction(deps.pool, (tx) => applyPaymentIntent(tx, pi, deps.clock.seconds()));
    logger.info('deposit hold released on cancel', { bookingId, intentId: charge.intentId });
  }
  await deps.pool.query('INSERT INTO processed_messages (consumer, message_id, processed_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [
    CONSUMER,
    message.id,
    deps.clock.now(),
  ]);
}

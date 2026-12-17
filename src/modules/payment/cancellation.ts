import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import { logger } from '../../infra/logger';
import type { BusMessage } from '../../infra/outbox/bus';
import type { BookingEventPayload, LateRentPaymentPayload } from '../../shared/events';
import { syncPendingDeposits } from './deposit-sync';
import { withMoneyLock } from './money-lock';
import { syncRefundsBeforeRefund } from './refund-guard';
import { applyRefund, applyPaymentIntent, providerFeeReturned } from './ledger.repository';

const CONSUMER = 'payment.release-holds-on-cancel';

/**
 * A cancelled booking keeps no deposit: every hold still on the renter's card is released. Rent recorded after
 * cancellation is handled separately by refundLateRent.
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

/** A delayed or retried delivery refunds only the amount still held by the provider. */
export async function refundLateRent(deps: Deps, message: BusMessage): Promise<void> {
  const { bookingId, intentId } = message.payload as LateRentPaymentPayload;
  // Waiting deliveries would occupy connections needed by the lock holder to write the refund.
  const result = await withMoneyLock(deps, bookingId, 'skip', async () => {
    const money = await syncRefundsBeforeRefund(deps, { bookingId, intentId });
    const amount = money.charges.find((charge) => charge.intentId === intentId)?.refundable ?? 0;
    if (!amount) return;
    const refund = await deps.provider.createRefund({ intentId, amount, metadata: { lendlotRequestedBy: 'system:booking-cancelled' } });
    const fee = await providerFeeReturned(deps, refund, { fallback: true });
    await withTransaction(deps.pool, (tx) => applyRefund(tx, deps, refund, refund.created, fee));
  });
  if (result === null) throw new Error(`Money lock busy for ${bookingId}, retry late rent refund`);
}

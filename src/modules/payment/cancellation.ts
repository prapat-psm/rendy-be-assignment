import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import { logger } from '../../infra/logger';
import type { BusMessage } from '../../infra/outbox/bus';
import type { BookingEventPayload } from '../../shared/events';
import { syncPendingDeposits } from './deposit-sync';
import { Topic, type LateRentPaymentPayload } from '../../shared/events';
import { withMoneyLock } from './money-lock';
import { syncRefundsBeforeRefund } from './refund-guard';
import { applyRefund, applyPaymentIntent } from './ledger.repository';

const CONSUMER = 'payment.release-holds-on-cancel';

/**
 * A cancelled booking keeps no deposit: every hold still on the renter's card is released. Rent paid before the cancel
 * stays with the lender, who refunds it (`refundRenter`). Rent that lands after the cancel is refunded automatically by
 * `refundLateRent` and the hourly `sweepLateRentRefunds`.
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

/**
 * Refunds what is still refundable on a rent payment that landed after the booking was cancelled. Safe to repeat: it
 * syncs the provider's refunds first and refunds only the rest. Returns 'busy' when another money operation holds the
 * booking's lock; it never waits for it, so it never holds a pool connection the lock holder needs.
 */
async function refundLateRentNow(deps: Deps, input: LateRentPaymentPayload): Promise<'done' | 'busy'> {
  const result = await withMoneyLock(deps, input.bookingId, 'skip', async () => {
    const money = await syncRefundsBeforeRefund(deps, input);
    const amount = money.charges.find((charge) => charge.intentId === input.intentId)?.refundable ?? 0;
    if (!amount) return 'done' as const;
    const refund = await deps.provider.createRefund({ intentId: input.intentId, amount, metadata: { lendlotRequestedBy: 'system:booking-cancelled' } });
    await withTransaction(deps.pool, (tx) => applyRefund(tx, deps, refund, refund.created));
    return 'done' as const;
  });
  return result ?? 'busy';
}

/** A delayed or retried delivery refunds only the amount still held by the provider. */
export async function refundLateRent(deps: Deps, message: BusMessage): Promise<void> {
  const { bookingId, intentId } = message.payload as LateRentPaymentPayload;
  // A busy lock is thrown so the bus redelivers. If the bus gives up (dead letter) or drops the message, the hourly
  // sweep below still refunds it.
  if ((await refundLateRentNow(deps, { bookingId, intentId })) === 'busy') throw new Error(`Money lock busy for ${bookingId}, retry late rent refund`);
}

/**
 * Hourly: every late rent payment the ledger still shows as refundable. The outbox row written with the payment is the
 * durable record that a refund is owed, so this does not depend on the bus delivering the message.
 */
export async function sweepLateRentRefunds(deps: Deps): Promise<{ checked: number; refunded: number; busy: number; errors: number }> {
  const { rows } = await deps.pool.query<{ booking_id: string; intent_id: string }>(
    `SELECT DISTINCT o.payload->>'bookingId' AS booking_id, o.payload->>'intentId' AS intent_id
       FROM outbox o
      WHERE o.topic = $1
        AND (SELECT coalesce(sum(CASE WHEN e.kind = 'PAYMENT' THEN e.amount WHEN e.kind = 'REFUND' THEN -e.amount
                                      WHEN e.kind = 'REFUND_REVERSED' THEN e.amount ELSE 0 END), 0)
               FROM ledger_entries e WHERE e.intent_id = o.payload->>'intentId') > 0`,
    [Topic.LateRentPayment],
  );
  let refunded = 0;
  let busy = 0;
  let errors = 0;
  for (const row of rows) {
    try {
      if ((await refundLateRentNow(deps, { bookingId: row.booking_id, intentId: row.intent_id })) === 'busy') busy += 1;
      else refunded += 1;
    } catch (err) {
      errors += 1;
      logger.error('late rent refund failed; will retry next hour', { bookingId: row.booking_id, intentId: row.intent_id, error: String(err) });
    }
  }
  if (rows.length) logger.warn('late rent refunds the bus had not finished', { checked: rows.length, refunded, busy, errors });
  return { checked: rows.length, refunded, busy, errors };
}

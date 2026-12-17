import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../shared/errors';
import { newId } from '../../shared/ids';
import { assertSatang } from '../../shared/money';
import { chargesTotalOf } from '../bill/repository';
import { bookingWithPhase, type Ctx } from '../booking/service';
import { platformFee } from './fees';
import { applyRefund, chargesOf, findCharge, loadBookingMoney, providerFeeReturned, type ChargePurpose } from './ledger.repository';
import { withMoneyLock } from './money-lock';
import { LedgerBehindProvider, syncRefundsBeforeRefund } from './refund-guard';
import { findSettlement, isFinished } from './settlement.service';

const PAYABLE_PHASES = ['accepted', 'in_rental'];

/**
 * The renter starts a checkout: RENT pays what the bill asks now, DEPOSIT places the deposit hold on the card, BALANCE
 * pays the balance a settlement left. Returns the PaymentIntent the client confirms. Repeating a requestId returns the
 * same charge, except on a cancelled booking, which answers CONFLICT even for a repeat: handing the client the old
 * intent again would invite it to pay for a booking that no longer exists. If that intent is still confirmed at the
 * provider, the payment is recorded and refunded automatically (`refundLateRent`, `sweepLateRentRefunds`).
 */
export async function startPayment(deps: Deps, ctx: Ctx, input: { bookingId: string; purpose: ChargePurpose; requestId: string }) {
  const booking = await bookingWithPhase(deps.pool, input.bookingId);
  if (!booking) return notFound('Booking not found');
  if (booking.renterId !== ctx.userId) forbidden('Only the renter pays for a booking');

  // Before the requestId replay on purpose: see the comment above.
  if (booking.phase === 'cancelled') conflict('Nothing to pay on a cancelled booking');

  const { rows: same } = await deps.pool.query<{ id: string; intent_id: string; amount: number }>(
    'SELECT id, intent_id, amount FROM payment_charges WHERE request_id = $1',
    [input.requestId],
  );
  if (same[0]) return { chargeId: same[0].id, intentId: same[0].intent_id, amount: same[0].amount };

  const charges = await chargesOf(deps.pool, booking.id);
  let amount: number;
  switch (input.purpose) {
    case 'RENT': {
      if (!PAYABLE_PHASES.includes(booking.phase)) conflict(`Nothing to pay in phase ${booking.phase}`);
      const money = await loadBookingMoney(deps.pool, booking.id);
      amount = ((await chargesTotalOf(deps.pool, booking.id)) ?? 0) - money.netPaid;
      break;
    }
    case 'DEPOSIT': {
      if (!PAYABLE_PHASES.includes(booking.phase)) conflict(`No deposit can be held in phase ${booking.phase}`);
      if (charges.some((c) => c.purpose === 'DEPOSIT' && c.status !== 'canceled')) conflict('A deposit is already held');
      amount = booking.depositAmount;
      break;
    }
    case 'BALANCE': {
      const settlement = await findSettlement(deps.pool, booking.id);
      if (!settlement || !isFinished(settlement)) return conflict('There is no balance to pay before the booking is settled');
      amount = settlement.outcome?.balanceDue ?? 0;
      break;
    }
    default:
      return badRequest(`Unknown purpose ${String(input.purpose)}`);
  }
  if (amount <= 0) conflict('Nothing to pay');

  const chargeId = newId('ch');
  const manual = input.purpose === 'DEPOSIT';
  const pi = await deps.provider.createPaymentIntent({
    amount,
    captureMethod: manual ? 'manual' : 'automatic',
    // The fee on a deposit is taken only on what is captured.
    applicationFeeAmount: manual ? null : platformFee(amount, deps.config.platformFeeBps),
    metadata: { lendlotBookingId: booking.id, lendlotChargeId: chargeId, purpose: input.purpose },
  });
  await deps.pool.query(
    `INSERT INTO payment_charges (id, booking_id, purpose, intent_id, amount, status, request_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [chargeId, booking.id, input.purpose, pi.id, amount, pi.status, input.requestId, deps.clock.now()],
  );
  return { chargeId, intentId: pi.id, amount };
}

/**
 * The lender gives money back to the renter before the booking is settled (a late delivery, a missing part).
 * After settlement the lender lowers the bill instead and the settlement refunds the difference.
 */
export async function refundRenter(deps: Deps, ctx: Ctx, input: { bookingId: string; chargeId: string; amount: number; requestId: string }) {
  assertSatang(input.amount, 'amount');
  if (input.amount <= 0) badRequest('A refund must be positive');
  const booking = await bookingWithPhase(deps.pool, input.bookingId);
  if (!booking) return notFound('Booking not found');
  if (booking.lenderId !== ctx.userId) forbidden('Only the lender can refund the renter');
  const charge = await findCharge(deps.pool, input.chargeId);
  if (!charge || charge.bookingId !== booking.id) return notFound('Payment not found');
  const settlement = await findSettlement(deps.pool, booking.id);
  if (settlement && isFinished(settlement)) conflict('The booking is settled; lower the bill instead');

  const done = await withMoneyLock(deps, booking.id, 'skip', async () => {
    let money;
    try {
      money = await syncRefundsBeforeRefund(deps, { bookingId: booking.id, intentId: charge.intentId });
    } catch (err) {
      if (err instanceof LedgerBehindProvider) conflict('Refunds on this payment are still being recorded; try again in a minute');
      throw err;
    }
    const refundable = money.charges.find((c) => c.intentId === charge.intentId)?.refundable ?? 0;
    if (input.amount > refundable) badRequest(`At most ${refundable} can be refunded from this payment`);
    const refund = await deps.provider.createRefund({
      intentId: charge.intentId,
      amount: input.amount,
      metadata: { lendlotRequestedBy: ctx.userId, lendlotRequestId: input.requestId },
    });
    const fee = await providerFeeReturned(deps, refund, { fallback: true });
    await withTransaction(deps.pool, (tx) => applyRefund(tx, deps, refund, refund.created, fee));
    return { refundId: refund.id, amount: refund.amount };
  });
  if (!done) throw new AppError('CONFLICT', 'Another payment operation is running on this booking');
  return done;
}

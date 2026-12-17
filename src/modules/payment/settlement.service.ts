import type { PaymentIntent, Refund } from '../../infra/provider/types';
import { isOutsideRefund } from './refund-origin';
import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import { logger } from '../../infra/logger';
import { enqueue } from '../../infra/outbox/outbox';
import { conflict, forbidden, notFound } from '../../shared/errors';
import { Topic } from '../../shared/events';
import { newId } from '../../shared/ids';
import type { Satang } from '../../shared/money';
import { chargesTotalOf } from '../bill/repository';
import { bookingWithPhase, type Ctx } from '../booking/service';
import { platformFee } from './fees';
import { applyPaymentIntent, applyRefund, chargesOf, lastLedgerId, loadBookingMoney, providerFeeReturned, recordHoldRemainderFromProvider } from './ledger.repository';
import { withMoneyLock } from './money-lock';
import { syncRefundsBeforeRefund } from './refund-guard';
import { planSettlement, type SettlementPlan, type SettlementStep } from './settlement-plan';

export type SettlementStatus = 'EXECUTING' | 'COMPLETED' | 'COMPLETED_BALANCE_DUE' | 'FAILED';
export const SETTLEMENT_FINISHED: readonly SettlementStatus[] = ['COMPLETED', 'COMPLETED_BALANCE_DUE'];

export type SettlementOutcome = {
  balanceDue: Satang;
  /** Paid beyond the bill that could not be refunded. */
  overpaid: Satang;
  /** The newest ledger entry the outcome accounts for. */
  checkpoint: number;
  closedAt: string;
  error?: string;
};

export type Settlement = {
  id: string;
  bookingId: string;
  status: SettlementStatus;
  plan: SettlementPlan;
  outcome: SettlementOutcome | null;
  createdBy: string;
  createdAt: Date;
  closedAt: Date | null;
};

type Row = { id: string; booking_id: string; status: SettlementStatus; plan: SettlementPlan; outcome: SettlementOutcome | null; created_by: string; created_at: Date; closed_at: Date | null };

const toSettlement = (r: Row): Settlement => ({
  id: r.id,
  bookingId: r.booking_id,
  status: r.status,
  plan: r.plan,
  outcome: r.outcome,
  createdBy: r.created_by,
  createdAt: r.created_at,
  closedAt: r.closed_at,
});

export async function findSettlement(db: Deps['pool'], bookingId: string): Promise<Settlement | null> {
  const { rows } = await db.query<Row>('SELECT * FROM settlements WHERE booking_id = $1', [bookingId]);
  return rows[0] ? toSettlement(rows[0]) : null;
}

export const isFinished = (s: Pick<Settlement, 'status'>): boolean => SETTLEMENT_FINISHED.includes(s.status);

/**
 * The lender settles a returned booking: the bill is collected from what the renter paid and the deposit hold, the
 * rest of the hold is released, an overpayment is refunded, and what the hold cannot cover becomes a balance due.
 * Payment then announces `payment.booking.settled`.
 */
export async function settleBooking(deps: Deps, ctx: Ctx, input: { bookingId: string }): Promise<Settlement> {
  const booking = await bookingWithPhase(deps.pool, input.bookingId);
  if (!booking) return notFound('Booking not found');
  if (booking.lenderId !== ctx.userId) forbidden('Only the lender can settle a booking');
  if (booking.phase !== 'returned') conflict('Only a returned booking can be settled');

  const result = await withMoneyLock(deps, booking.id, 'skip', async () => {
    const existing = await findSettlement(deps.pool, booking.id);
    if (existing && isFinished(existing)) return existing;

    const chargesTotal = (await chargesTotalOf(deps.pool, booking.id)) ?? 0;
    const money = await loadBookingMoney(deps.pool, booking.id);
    const charges = await chargesOf(deps.pool, booking.id);
    const holds = charges
      .filter((c) => c.purpose === 'DEPOSIT' && c.status === 'requires_capture')
      .map((c) => ({ intentId: c.intentId, amount: c.amount }));
    const plan = planSettlement({
      chargesTotal,
      netPaid: money.netPaid,
      holds,
      refundable: money.charges.map((c) => ({ intentId: c.intentId, refundable: c.refundable })),
    });

    const id = existing?.id ?? newId('stl');
    await deps.pool.query(
      `INSERT INTO settlements (id, booking_id, status, plan, created_by, created_at) VALUES ($1, $2, 'EXECUTING', $3, $4, $5)
       ON CONFLICT (booking_id) DO UPDATE SET status = 'EXECUTING', plan = EXCLUDED.plan, outcome = NULL`,
      [id, booking.id, JSON.stringify(plan), ctx.userId, deps.clock.now()],
    );
    try {
      for (const step of plan.steps) await executeStep(deps, id, booking.id, step);
    } catch (err) {
      logger.error('settlement step failed', { settlementId: id, error: String(err) });
      await deps.pool.query(`UPDATE settlements SET status = 'FAILED', outcome = $2 WHERE id = $1`, [id, JSON.stringify({ error: String(err) })]);
      throw err;
    }
    return finish(deps, id, chargesTotal);
  });
  if (!result) return conflict('This booking is being settled right now');
  return result;
}

async function classifyRelease(deps: Deps, pi: PaymentIntent, refund: Refund): Promise<'remainder' | 'real' | 'ambiguous'> {
  if (refund.amount > pi.amountReceived) return 'remainder';
  const fee = await providerFeeReturned(deps, refund);
  if (fee === undefined) return 'ambiguous';
  if (fee > 0) return 'real';
  return (pi.applicationFeeAmount ?? 0) * refund.amount >= pi.amountReceived ? 'remainder' : 'ambiguous';
}

async function executeStep(deps: Deps, settlementId: string, bookingId: string, step: SettlementStep): Promise<void> {
  switch (step.type) {
    case 'CAPTURE_HOLD': {
      const pi = await deps.provider.capturePaymentIntent({
        intentId: step.intentId,
        amountToCapture: step.amount,
        applicationFeeAmount: platformFee(step.amount, deps.config.platformFeeBps),
      });
      await withTransaction(deps.pool, (tx) => applyPaymentIntent(tx, pi, deps.clock.seconds()));
      if (pi.amountReceived < pi.amount) {
        // BE-3: the provider answers a partial capture with its own Refund for the rest of the hold. Record it now, while
        // we know it came from this capture. A failure here is not the settlement's: the webhook still classifies it.
        try {
          const refunds = await deps.provider.listRefunds(pi.id);
          const candidates = refunds.filter((r) => r.paymentIntentId === pi.id && r.amount === pi.amount - pi.amountReceived
            && isOutsideRefund(r.metadata) && (r.status === 'succeeded' || r.status === 'pending'));
          if (candidates.length !== 1) {
            logger.warn('unexpected hold remainder candidate count', { intentId: pi.id, count: candidates.length });
          } else {
            const candidate = candidates[0]!;
            const kind = await classifyRelease(deps, pi, candidate);
            if (kind === 'remainder') {
              await withTransaction(deps.pool, (tx) => recordHoldRemainderFromProvider(tx, pi, candidate, deps.clock.seconds()));
            } else {
              logger.warn('outside refund requires webhook reconciliation', { intentId: pi.id, refundId: candidate.id, kind });
            }
          }
        } catch (err) {
          logger.error('could not record the hold remainder after capture; its webhook falls back to the amount-and-time rule', { intentId: pi.id, error: String(err) });
        }
      }
      return;
    }
    case 'RELEASE_HOLD': {
      const pi = await deps.provider.cancelPaymentIntent({ intentId: step.intentId });
      await withTransaction(deps.pool, (tx) => applyPaymentIntent(tx, pi, deps.clock.seconds()));
      return;
    }
    case 'REFUND': {
      const money = await syncRefundsBeforeRefund(deps, { bookingId, intentId: step.intentId });
      const refundable = money.charges.find((c) => c.intentId === step.intentId)?.refundable ?? 0;
      const amount = Math.min(step.amount, refundable);
      if (amount <= 0) return;
      const refund = await deps.provider.createRefund({ intentId: step.intentId, amount, metadata: { lendlotSettlementId: settlementId } });
      const fee = await providerFeeReturned(deps, refund, { fallback: true });
      await withTransaction(deps.pool, (tx) => applyRefund(tx, deps, refund, refund.created, fee));
      return;
    }
  }
}

/** Closes the settlement on the money as the ledger has it now. The first close announces `payment.booking.settled`. */
async function finish(deps: Deps, settlementId: string, chargesTotal: Satang): Promise<Settlement> {
  const { rows } = await deps.pool.query<Row>('SELECT * FROM settlements WHERE id = $1', [settlementId]);
  const settlement = toSettlement(rows[0]!);
  const money = await loadBookingMoney(deps.pool, settlement.bookingId);
  const balanceDue = Math.max(0, chargesTotal - money.netPaid);
  const outcome: SettlementOutcome = {
    balanceDue,
    overpaid: Math.max(0, money.netPaid - chargesTotal),
    checkpoint: await lastLedgerId(deps.pool, settlement.bookingId),
    closedAt: deps.clock.now().toISOString(),
  };
  const status: SettlementStatus = balanceDue > 0 ? 'COMPLETED_BALANCE_DUE' : 'COMPLETED';
  const at = deps.clock.now();
  return withTransaction(deps.pool, async (tx) => {
    const { rows: updated } = await tx.query<Row>(
      'UPDATE settlements SET status = $2, outcome = $3, closed_at = coalesce(closed_at, $4) WHERE id = $1 RETURNING *',
      [settlementId, status, JSON.stringify(outcome), at],
    );
    if (!isFinished(settlement)) {
      await enqueue(tx, {
        topic: Topic.PaymentBookingSettled,
        key: settlement.bookingId,
        payload: { bookingId: settlement.bookingId, settlementId, owed: settlement.plan.owed, balanceDue, occurredAt: at.toISOString() },
        at,
      });
    }
    return toSettlement(updated[0]!);
  });
}

/**
 * Money that moved after a settlement closed (a late webhook, a balance paid, a refund from the dashboard): square the
 * settlement up with the bill again. Refunds what is now overpaid, and records what is now due.
 * Skipped when another money operation holds the booking; the hourly job picks it up.
 */
export async function reconcileAfterSettlement(deps: Deps, bookingId: string): Promise<Settlement | null> {
  const settlement = await findSettlement(deps.pool, bookingId);
  if (!settlement || !isFinished(settlement)) return null;
  return withMoneyLock(deps, bookingId, 'skip', async () => {
    const chargesTotal = (await chargesTotalOf(deps.pool, bookingId)) ?? 0;
    const money = await loadBookingMoney(deps.pool, bookingId);
    if (money.netPaid > chargesTotal) {
      const plan = planSettlement({ chargesTotal, netPaid: money.netPaid, holds: [], refundable: money.charges.map((c) => ({ intentId: c.intentId, refundable: c.refundable })) });
      for (const step of plan.steps) await executeStep(deps, settlement.id, bookingId, step);
    }
    return finish(deps, settlement.id, chargesTotal);
  });
}

/** Hourly backstop: settled bookings with money recorded after their settlement last closed. */
export async function reconcileSettledBookings(deps: Deps): Promise<{ checked: number; errors: number }> {
  const { rows } = await deps.pool.query<{ booking_id: string }>(
    `SELECT s.booking_id FROM settlements s
      WHERE s.status IN ('COMPLETED', 'COMPLETED_BALANCE_DUE')
        AND EXISTS (SELECT 1 FROM ledger_entries e WHERE e.booking_id = s.booking_id AND e.id > coalesce((s.outcome->>'checkpoint')::bigint, 0))`,
  );
  let errors = 0;
  for (const { booking_id } of rows) {
    try {
      await reconcileAfterSettlement(deps, booking_id);
    } catch (err) {
      errors += 1;
      logger.error('post-settlement reconcile failed; will retry', { bookingId: booking_id, error: String(err) });
    }
  }
  return { checked: rows.length, errors };
}

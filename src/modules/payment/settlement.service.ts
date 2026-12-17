import { syncPendingDeposits } from './deposit-sync';
import type { PaymentIntent, Refund } from '../../infra/provider/types';
import { isOutsideRefund } from './refund-origin';
import type { Deps } from '../../app/deps';
import type { BusMessage } from '../../infra/outbox/bus';
import { withTransaction } from '../../infra/db/pool';
import { logger } from '../../infra/logger';
import { enqueue } from '../../infra/outbox/outbox';
import { conflict, forbidden, notFound } from '../../shared/errors';
import { Topic } from '../../shared/events';
import { newId } from '../../shared/ids';
import type { Satang } from '../../shared/money';
import { chargesTotalOf, closeLockedBill } from '../bill/repository';
import { bookingWithPhase, lockBookingAndPhase, type Ctx } from '../booking/service';
import { platformFee } from './fees';
import { applyPaymentIntent, applyRefund, chargesOf, lastLedgerId, loadBookingMoney, providerFeeReturned, recordHoldRemainderFromProvider } from './ledger.repository';
import { withMoneyLock } from './money-lock';
import { syncRefundsBeforeRefund } from './refund-guard';
import { planSettlement, type SettlementPlan, type SettlementStep } from './settlement-plan';

export type SettlementStatus = 'EXECUTING' | 'COMPLETED' | 'COMPLETED_BALANCE_DUE' | 'FAILED';
export const SETTLEMENT_FINISHED: readonly SettlementStatus[] = ['COMPLETED', 'COMPLETED_BALANCE_DUE'];

export type SettlementOutcome = {
  balanceDue: Satang;
  /** The bill's charges_total this outcome accounts for. Missing on outcomes written before BE-5 (plan.chargesTotal then). */
  chargesTotal?: Satang;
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

    await syncPendingDeposits(deps, booking.id);
    // Close the bill, read it, plan and record the settlement in one transaction under the booking row lock: no entry
    // can be added after the read, every entry committed before it is priced, and the bill is never closed without
    // the settlement that closed it. The provider is called only after this commits.
    const id = existing?.id ?? newId('stl');
    const plan = await withTransaction(deps.pool, async (tx) => {
      if ((await lockBookingAndPhase(tx, booking.id)) !== 'returned') conflict('Only a returned booking can be settled');
      const { chargesTotal } = await closeLockedBill(tx, { bookingId: booking.id, settlementId: id, at: deps.clock.now() });
      const money = await loadBookingMoney(tx, booking.id);
      const holds = (await chargesOf(tx, booking.id))
        .filter((c) => c.purpose === 'DEPOSIT' && c.status === 'requires_capture')
        .map((c) => ({ intentId: c.intentId, amount: c.amount }));
      const planned = planSettlement({
        chargesTotal,
        netPaid: money.netPaid,
        holds,
        refundable: money.charges.map((c) => ({ intentId: c.intentId, refundable: c.refundable })),
      });
      await tx.query(
        `INSERT INTO settlements (id, booking_id, status, plan, created_by, created_at, executing_since) VALUES ($1, $2, 'EXECUTING', $3, $4, $5, $5)
         ON CONFLICT (booking_id) DO UPDATE SET status = 'EXECUTING', plan = EXCLUDED.plan, outcome = NULL, executing_since = EXCLUDED.executing_since`,
        [id, booking.id, JSON.stringify(planned), ctx.userId, deps.clock.now()],
      );
      return planned;
    });
    try {
      for (const step of plan.steps) await executeStep(deps, id, booking.id, step);
      // Await here so a failed final refund follows the same retry path as a planned step.
      return await squareUp(deps, id, booking.id);
    } catch (err) {
      // The bill stays closed: a provider call that failed or timed out may still have gone through, so this cannot
      // tell whether money moved. The lender's next Settle reprices from the bill as it is then (lowering it works,
      // raising does not), and the hourly job reports the settlement as stuck until then.
      logger.error('settlement step failed', { settlementId: id, error: String(err) });
      await deps.pool.query(`UPDATE settlements SET status = 'FAILED', outcome = $2 WHERE id = $1`, [id, JSON.stringify({ error: String(err) })]);
      throw err;
    }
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
async function finish(deps: Deps, settlementId: string, chargesTotal: Satang, opts: { legacy?: boolean } = {}): Promise<Settlement> {
  const { rows } = await deps.pool.query<Row>('SELECT * FROM settlements WHERE id = $1', [settlementId]);
  const settlement = toSettlement(rows[0]!);
  const money = await loadBookingMoney(deps.pool, settlement.bookingId);
  const balanceDue = Math.max(0, chargesTotal - money.netPaid);
  const outcome: SettlementOutcome = {
    balanceDue,
    ...(opts.legacy ? {} : { chargesTotal }),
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
 * Squares a settlement up with the bill and the ledger as they are now: refunds what the renter paid beyond the bill and
 * records what is still due. Works from state, not from what changed, so running it again changes nothing. Call it
 * holding the money lock.
 */
async function squareUp(deps: Deps, settlementId: string, bookingId: string): Promise<Settlement> {
  const settlement = (await findSettlement(deps.pool, bookingId))!;
  const bill = (await chargesTotalOf(deps.pool, bookingId)) ?? 0;
  // A settlement written before BE-5 (outcome without chargesTotal) may have a bill above what it priced: an entry that
  // was never collected. Billing that is for people to decide (legacyBillsToReview), so it is squared up on at most
  // what it priced, and keeps no chargesTotal so it stays in review.
  const legacy = settlement.outcome !== null && settlement.outcome.chargesTotal === undefined;
  const chargesTotal = legacy ? Math.min(bill, settlement.plan.chargesTotal) : bill;
  const money = await loadBookingMoney(deps.pool, bookingId);
  if (money.netPaid > chargesTotal) {
    const plan = planSettlement({ chargesTotal, netPaid: money.netPaid, holds: [], refundable: money.charges.map((c) => ({ intentId: c.intentId, refundable: c.refundable })) });
    for (const step of plan.steps) await executeStep(deps, settlementId, bookingId, step);
  }
  return finish(deps, settlementId, chargesTotal, { legacy });
}

/**
 * Money that moved after a settlement closed (a late webhook, a balance paid, a refund from the dashboard), or a bill
 * that went down after it: square the settlement up again. Returns 'busy' when a settlement or another money operation holds the
 * booking; the caller retries, and the hourly job is the backstop.
 */
export async function reconcileAfterSettlement(deps: Deps, bookingId: string): Promise<Settlement | null | 'busy'> {
  const settlement = await findSettlement(deps.pool, bookingId);
  if (!settlement || settlement.status === 'FAILED') return null;
  const done = await withMoneyLock(deps, bookingId, 'skip', async () => {
    const now = (await findSettlement(deps.pool, bookingId))!;
    if (isFinished(now)) return squareUp(deps, now.id, bookingId);
    // EXECUTING, yet we hold the money lock: the settlement that wrote it died during its provider calls. Retrying
    // cannot help; the lender's next Settle reprices from the bill as it is then.
    logger.warn('settlement left EXECUTING with nobody running it; retry Settle', { bookingId, settlementId: now.id });
    return 'stuck' as const;
  });
  // null: the lock is taken, so a settlement (EXECUTING) or another money operation is running now. Retry after it.
  if (done === null) return 'busy';
  return done === 'stuck' ? null : done;
}

/**
 * Bus consumer for `bill.entry_added`. After a settlement the bill can only go down (the closure refuses the rest), and
 * the renter is refunded the difference at once. Before a settlement there is nothing to do: it prices the bill when
 * it runs. When the booking is busy with another money operation the handler throws, so the bus delivers again.
 */
export async function onBillEntryAdded(deps: Deps, message: BusMessage): Promise<'reconciled' | 'ignored'> {
  const { bookingId, amount } = (message.payload as { bookingId?: unknown; amount?: unknown } | null) ?? {};
  if (typeof bookingId !== 'string') {
    logger.error('bill.entry_added: unreadable payload', { messageId: message.id });
    return 'ignored';
  }
  // An entry that raised the bill was accepted before the bill closed, so a settlement prices it: nothing to refund.
  if (typeof amount === 'number' && amount > 0) return 'ignored';
  const result = await reconcileAfterSettlement(deps, bookingId);
  if (result === 'busy') throw new Error(`booking ${bookingId} is busy with another money operation; deliver again`);
  return result ? 'reconciled' : 'ignored';
}

/**
 * Hourly backstop: settled bookings with money recorded after their settlement last closed, or whose bill went down
 * after it (a dropped `bill.entry_added`). Only settlements written since BE-5 are compared with the bill: their bill
 * was closed when they priced it, so the bill can only have gone down and squaring up only refunds. A settlement
 * written before BE-5 may have a bill above what it priced (an entry that slipped in); charging the renter for it long
 * after the rental is for people to decide, so those are reported by `legacyBillsToReview` and left alone.
 * A booking busy with another money operation is skipped, not an error: the next run picks it up.
 */
export async function reconcileSettledBookings(deps: Deps): Promise<{ checked: number; skipped: number; errors: number }> {
  const { rows } = await deps.pool.query<{ booking_id: string }>(
    `SELECT s.booking_id FROM settlements s
      WHERE s.status IN ('COMPLETED', 'COMPLETED_BALANCE_DUE')
        AND (EXISTS (SELECT 1 FROM ledger_entries e WHERE e.booking_id = s.booking_id AND e.id > coalesce((s.outcome->>'checkpoint')::bigint, 0))
          OR EXISTS (SELECT 1 FROM bill_summary b WHERE b.booking_id = s.booking_id
                      AND s.outcome ? 'chargesTotal' AND b.charges_total <> (s.outcome->>'chargesTotal')::bigint))`,
  );
  let skipped = 0;
  let errors = 0;
  for (const { booking_id } of rows) {
    try {
      if ((await reconcileAfterSettlement(deps, booking_id)) === 'busy') skipped += 1;
    } catch (err) {
      errors += 1;
      logger.error('post-settlement reconcile failed; will retry', { bookingId: booking_id, error: String(err) });
    }
  }
  return { checked: rows.length, skipped, errors };
}

/** Settlements written before BE-5 whose bill is now above what they priced: entries that were never collected. */
export async function legacyBillsToReview(db: Deps['pool']): Promise<{ bookingId: string; pricedTotal: Satang; chargesTotal: Satang }[]> {
  const { rows } = await db.query<{ booking_id: string; priced: number; charges_total: number }>(
    `SELECT s.booking_id, (s.plan->>'chargesTotal')::bigint AS priced, b.charges_total
       FROM settlements s JOIN bill_summary b ON b.booking_id = s.booking_id
      WHERE s.status IN ('COMPLETED', 'COMPLETED_BALANCE_DUE') AND NOT (s.outcome ? 'chargesTotal')
        AND b.charges_total > (s.plan->>'chargesTotal')::bigint
      ORDER BY s.booking_id`,
  );
  return rows.map((r) => ({ bookingId: r.booking_id, pricedTotal: Number(r.priced), chargesTotal: Number(r.charges_total) }));
}

/** How long a settlement may stay EXECUTING before it is reported as stuck: far longer than its provider calls take. */
export const STUCK_AFTER_MS = 15 * 60_000;

/**
 * Settlements that will not finish on their own: FAILED, or EXECUTING for longer than STUCK_AFTER_MS. Their bill stays
 * closed, and a bill lowered meanwhile is not refunded until the lender settles again, so someone has to look.
 */
export async function stuckSettlements(deps: Deps): Promise<{ bookingId: string; settlementId: string; status: SettlementStatus; since: Date }[]> {
  const { rows } = await deps.pool.query<{ booking_id: string; id: string; status: SettlementStatus; since: Date }>(
    `SELECT booking_id, id, status, coalesce(executing_since, created_at) AS since FROM settlements
      WHERE status = 'FAILED' OR (status = 'EXECUTING' AND coalesce(executing_since, created_at) < $1)
      ORDER BY 4`,
    [new Date(deps.clock.now().getTime() - STUCK_AFTER_MS)],
  );
  return rows.map((r) => ({ bookingId: r.booking_id, settlementId: r.id, status: r.status, since: r.since }));
}

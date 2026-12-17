import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import { enqueue } from '../../infra/outbox/outbox';
import { badRequest, conflict, forbidden, notFound } from '../../shared/errors';
import { Topic } from '../../shared/events';
import { assertSatang } from '../../shared/money';
import { bookingWithPhase, roleOf, type Ctx } from '../booking/service';
import { computeBill, LENDER_ENTRY_RULES } from './bill';
import { bookingPhase } from '../booking/lifecycle';
import { listActivities } from '../booking/repository';
import { insertEntry, listEntries, lockBill } from './repository';
import type { Bill, BillEntry, BillEntryKind } from './types';

/** Phases in which the lender can still charge for the rental (damage is found on return). */
const BILLABLE_PHASES = ['accepted', 'in_rental', 'returned'];

/**
 * The lender adds a charge (DAMAGE) or a correction (ADJUSTMENT, either sign) to the bill. Payment collects the bill
 * when the lender settles the booking. Once payment starts pricing the settlement the bill is closed (bill_closures):
 * it can still go down (payment refunds the difference), but not up.
 */
export async function addBillEntry(
  deps: Deps,
  ctx: Ctx,
  input: { bookingId: string; kind: BillEntryKind; amount: number; note?: string },
): Promise<{ entry: BillEntry; chargesTotal: number }> {
  assertSatang(input.amount, 'amount');
  const rule = LENDER_ENTRY_RULES[input.kind];
  if (!rule) return badRequest(`A lender cannot add ${input.kind} entries`);
  if (!rule(input.amount)) badRequest(`Invalid amount for ${input.kind}`);

  const booking = await bookingWithPhase(deps.pool, input.bookingId);
  if (!booking) return notFound('Booking not found');
  if (roleOf(booking, ctx.userId) !== 'LENDER') forbidden('Only the lender can change the bill');

  return withTransaction(deps.pool, async (tx) => {
    // Decide under the booking row lock, on the bill as it is now. A settlement closes the bill under the same lock
    // (closeBill), so this entry is either committed before payment reads charges_total, or sees the closure here.
    if ((await lockBill(tx, booking.id)).closed) {
      // Payment has priced (or is pricing) the settlement. A charge now would never be collected; a correction
      // downwards is refunded when payment squares the settlement up (payment.square-up-on-bill-change).
      if (input.amount > 0) conflict('The bill is closed: the booking is being settled or is settled (if the last Settle failed, settle again). You can only lower it now');
    } else {
      const phase = bookingPhase((await listActivities(tx, booking.id)).map((a) => a.type));
      if (!BILLABLE_PHASES.includes(phase)) conflict(`The bill cannot change in phase ${phase}`);
    }

    const at = deps.clock.now();
    const entry = await insertEntry(tx, { bookingId: booking.id, kind: input.kind, amount: input.amount, note: input.note ?? null, createdBy: ctx.userId, at });
    const bill = computeBill(booking.id, await listEntries(tx, booking.id));
    if (bill.chargesTotal < 0) badRequest('The bill cannot go below zero');
    await enqueue(tx, {
      topic: Topic.BillEntryAdded,
      key: booking.id,
      payload: { bookingId: booking.id, entryId: entry.id, kind: entry.kind, amount: entry.amount, chargesTotal: bill.chargesTotal, occurredAt: at.toISOString() },
      at,
    });
    return { entry, chargesTotal: bill.chargesTotal };
  });
}

export async function getBill(deps: Deps, ctx: Ctx, input: { bookingId: string }): Promise<Bill> {
  const booking = await bookingWithPhase(deps.pool, input.bookingId);
  if (!booking) return notFound('Booking not found');
  if (!roleOf(booking, ctx.userId)) forbidden('Not your booking');
  return computeBill(booking.id, await listEntries(deps.pool, booking.id));
}

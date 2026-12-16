import type { Deps } from '../../app/deps';
import { forbidden, notFound } from '../../shared/errors';
import { formatTHB, type Satang } from '../../shared/money';
import { chargesTotalOf } from '../bill/repository';
import { bookingWithPhase, roleOf, type Ctx } from '../booking/service';
import type { BookingMoney } from './ledger';
import { chargesOf, loadBookingMoney } from './ledger.repository';
import { findSettlement, isFinished, type Settlement } from './settlement.service';
import { statusLabel } from './status';

export type PaymentSummary = {
  bookingId: string;
  chargesTotal: Satang;
  paid: Satang;
  refunded: Satang;
  netPaid: Satang;
  deposit: BookingMoney['deposit'];
  settlement: { id: string; status: Settlement['status']; balanceDue: Satang } | null;
  /** What the renter is asked to pay now. */
  balanceDue: Satang;
  charges: { id: string; purpose: string; amount: Satang; status: string; label: string }[];
  /** The line the renter's booking page shows. */
  message: string;
  /** Lender only. */
  platformFee?: Satang;
};

export function renterMessage(money: BookingMoney, settlement: Settlement | null, balanceDue: Satang): string {
  if (!settlement || !isFinished(settlement)) {
    return balanceDue > 0 ? `Pay ${formatTHB(balanceDue)} to confirm your booking.` : 'Paid. Enjoy your rental.';
  }
  if (balanceDue > 0) return `The lender charged extra damage of ${formatTHB(balanceDue)}. Please pay the balance.`;
  if (money.deposit.captured > 0) {
    return `The lender deducted ${formatTHB(money.deposit.captured)} from your deposit. ${formatTHB(money.deposit.released)} was released to your card.`;
  }
  return 'All settled. Your deposit was released.';
}

export async function getPaymentSummary(deps: Deps, ctx: Ctx, input: { bookingId: string }): Promise<PaymentSummary> {
  const booking = await bookingWithPhase(deps.pool, input.bookingId);
  if (!booking) return notFound('Booking not found');
  const role = roleOf(booking, ctx.userId);
  if (!role) return forbidden('Not your booking');

  const [chargesTotal, money, settlement, charges] = await Promise.all([
    chargesTotalOf(deps.pool, booking.id),
    loadBookingMoney(deps.pool, booking.id),
    findSettlement(deps.pool, booking.id),
    chargesOf(deps.pool, booking.id),
  ]);
  const total = chargesTotal ?? 0;
  const settled = settlement && isFinished(settlement) ? settlement : null;
  const balanceDue = settled ? (settled.outcome?.balanceDue ?? 0) : Math.max(0, total - money.netPaid);

  return {
    bookingId: booking.id,
    chargesTotal: total,
    paid: money.paid,
    refunded: money.refunded,
    netPaid: money.netPaid,
    deposit: money.deposit,
    settlement: settlement ? { id: settlement.id, status: settlement.status, balanceDue: settlement.outcome?.balanceDue ?? 0 } : null,
    balanceDue,
    charges: charges.map((c) => ({ id: c.id, purpose: c.purpose, amount: c.amount, status: c.status, label: statusLabel(c.status) })),
    message: renterMessage(money, settlement, balanceDue),
    ...(role === 'LENDER' ? { platformFee: money.platformFee } : {}),
  };
}

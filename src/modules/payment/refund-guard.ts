import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import type { BookingMoney } from './ledger';
import { applyRefund, intentLedger, isRefundBooked, loadBookingMoney, providerFeeReturned } from './ledger.repository';

/** The provider has refunds on a PaymentIntent that the ledger cannot record (yet): do not refund on these numbers. */
export class LedgerBehindProvider extends Error {
  constructor(readonly intentId: string) {
    super(`the provider has refunds on ${intentId} that the ledger has not recorded`);
    this.name = 'LedgerBehindProvider';
  }
}

/**
 * Call right before a refund of our own, and refund from what it returns. The amount is worked out from the ledger, and
 * a refund made elsewhere (the provider dashboard) reaches the ledger only when its webhook arrives. So: ask the provider
 * for every refund on the PaymentIntent, record the ones the ledger does not know (the ledger is idempotent per refund,
 * so the webhook arriving later changes nothing), and hand back the booking's money as it is now.
 */
export async function syncRefundsBeforeRefund(deps: Deps, input: { bookingId: string; intentId: string }): Promise<BookingMoney> {
  const refunds = await deps.provider.listRefunds(input.intentId);
  const live = refunds.filter((r) => r.status === 'succeeded' || r.status === 'pending');
  for (const refund of live) {
    if (await isRefundBooked(deps.pool, refund.id)) continue;
    let fee;
    try {
      fee = await providerFeeReturned(deps, refund);
    } catch {
      // No new refund has been issued yet. The caller can safely retry after the provider recovers.
      throw new LedgerBehindProvider(input.intentId);
    }
    await withTransaction(deps.pool, (tx) => applyRefund(tx, deps, refund, refund.created, fee));
  }
  const money = await loadBookingMoney(deps.pool, input.bookingId);
  // The provider lists its own Refund for the uncaptured part of a hold too; that is not money refunded from the charge.
  const remainders = live.length
    ? new Set((await intentLedger(deps.pool, input.intentId)).filter((e) => e.kind === 'HOLD_REMAINDER_REFUND').map((e) => e.objectId))
    : new Set<string>();
  const providerRefunded = live.filter((r) => !remainders.has(r.id)).reduce((s, r) => s + r.amount, 0);
  const ledgerRefunded = money.charges.find((c) => c.intentId === input.intentId)?.refunded ?? 0;
  if (providerRefunded > ledgerRefunded) throw new LedgerBehindProvider(input.intentId);
  return money;
}

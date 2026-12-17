import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import { logger } from '../../infra/logger';
import { applyPaymentIntent, chargesOf, type Charge } from './ledger.repository';
import { isTerminal } from './status';

/**
 * Before acting on deposit holds (settle, release on cancel), asks the provider for every deposit whose projected status
 * is neither terminal nor `requires_capture`. A hold whose webhooks were applied out of order (BE-1), or never arrived,
 * would otherwise be skipped: not captured at settlement, not released on cancel. Returns the charges as they are now.
 *
 * It calls the provider for each such deposit, abandoned checkouts (`requires_payment_method`) included. A provider
 * error is not caught on purpose: settling on the stale status is the BE-1 bug itself (renter billed, hold left on the
 * card). Settle fails and the lender retries; the cancel handler throws and the bus redelivers.
 */
export async function syncPendingDeposits(deps: Deps, bookingId: string): Promise<Charge[]> {
  const charges = await chargesOf(deps.pool, bookingId);
  const pending = charges.filter((c) => c.purpose === 'DEPOSIT' && c.status !== 'requires_capture' && !isTerminal(c.status));
  if (pending.length === 0) return charges;
  for (const charge of pending) {
    const pi = await deps.provider.retrievePaymentIntent(charge.intentId);
    if (pi.status !== charge.status) logger.info('deposit status refreshed from the provider', { chargeId: charge.id, from: charge.status, to: pi.status });
    // `status_at` is provider time, and a read has none. Keep the time we already have (or the intent's own creation time, also provider time and never later than any of its events), so a provider event stamped
    // after it still applies even if our clock runs ahead; the provider read wins the tie at that second.
    const at = charge.statusAt ?? pi.created;
    await withTransaction(deps.pool, (tx) => applyPaymentIntent(tx, pi, at, { source: 'provider_read', expected: { status: charge.status, statusAt: charge.statusAt } }));
  }
  return chargesOf(deps.pool, bookingId);
}

import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import { logger } from '../../infra/logger';
import { applyPaymentIntent, chargesOf, type Charge } from './ledger.repository';
import { isTerminal } from './status';

/**
 * Before acting on deposit holds (settle, release on cancel), asks the provider for every deposit whose projected status
 * is neither terminal nor `requires_capture`. A hold whose webhooks were applied out of order (BE-1), or never arrived,
 * would otherwise be skipped: not captured at settlement, not released on cancel. Returns the charges as they are now.
 */
export async function syncPendingDeposits(deps: Deps, bookingId: string): Promise<Charge[]> {
  const charges = await chargesOf(deps.pool, bookingId);
  const pending = charges.filter((c) => c.purpose === 'DEPOSIT' && c.status !== 'requires_capture' && !isTerminal(c.status));
  if (pending.length === 0) return charges;
  for (const charge of pending) {
    const pi = await deps.provider.retrievePaymentIntent(charge.intentId);
    if (pi.status !== charge.status) logger.info('deposit status refreshed from the provider', { chargeId: charge.id, from: charge.status, to: pi.status });
    await withTransaction(deps.pool, (tx) => applyPaymentIntent(tx, pi, deps.clock.seconds()));
  }
  return chargesOf(deps.pool, bookingId);
}

import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import { logger } from '../../infra/logger';
import { applyPaymentIntent, chargesOf, findCharge, type Charge } from './ledger.repository';
import { isTerminal } from './status';

const MAX_READS = 3;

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
  for (const first of pending) {
    let charge: Charge | null = first;
    // Compare-and-set: if a webhook moves the row while we read, our read may be the older one. Read again, a few times,
    // and fail closed (same as a provider error) rather than act on a status we could not confirm.
    for (let attempt = 1; ; attempt++) {
      let pi;
      try {
        pi = await deps.provider.retrievePaymentIntent(charge.intentId);
      } catch (error) {
        logger.error('deposit provider read failed', { bookingId, chargeId: charge.id, attempt });
        throw error;
      }
      if (pi.status !== charge.status) logger.info('deposit status refreshed from the provider', { chargeId: charge.id, from: charge.status, to: pi.status });
      // `status_at` is provider time, and a read has none. Keep the time we already have (or the intent's own creation
      // time, also provider time and never later than any of its events), so a provider event stamped after it still
      // applies even if our clock runs ahead; the provider read wins the tie at that second.
      const at = charge.statusAt ?? pi.created;
      const expected = { status: charge.status, statusAt: charge.statusAt };
      const applied = await withTransaction(deps.pool, (tx) => applyPaymentIntent(tx, pi, at, { source: 'provider_read', expected, observedAt: deps.clock.now() }));
      if (!applied?.moved) break;
      if (attempt >= MAX_READS) throw new Error(`deposit ${charge.id} kept changing while it was read from the provider`);
      charge = await findCharge(deps.pool, charge.id);
      if (!charge || charge.status === 'requires_capture' || isTerminal(charge.status)) break;
    }
  }
  return chargesOf(deps.pool, bookingId);
}

/** A decline can share a timestamp with processing and lose the webhook tie-break.
 * Recheck stale processing charges across all purposes before hourly ledger reconciliation.
 */
export async function refreshProcessingCharges(deps: Deps): Promise<number> {
  const cutoff = deps.clock.seconds() - 5 * 60;
  let cursor = '';
  let errors = 0;
  for (;;) {
    const { rows } = await deps.pool.query<{ id: string; intent_id: string; status_at: number | null }>(
      `SELECT id, intent_id, status_at FROM payment_charges
        WHERE status = 'processing' AND id > $1
          AND coalesce(status_at, extract(epoch FROM created_at)) <= $2
        ORDER BY id LIMIT 100`,
      [cursor, cutoff],
    );
    if (!rows.length) return errors;
    for (const row of rows) {
      cursor = row.id;
      try {
        const pi = await deps.provider.retrievePaymentIntent(row.intent_id);
        if (pi.status === 'processing') continue;
        const expected = { status: 'processing', statusAt: row.status_at };
        await withTransaction(deps.pool, (tx) =>
          applyPaymentIntent(tx, pi, row.status_at ?? pi.created, { source: 'provider_read', expected, observedAt: deps.clock.now() }),
        );
      } catch (error) {
        errors++;
        logger.error('scheduled payment refresh failed', { chargeId: row.id, error: String(error) });
      }
    }
  }
}

import { claimUnpublished } from '../infra/outbox/outbox';
import { logger } from '../infra/logger';
import { catchUpSettlements } from '../modules/booking/settlement-reaction';
import { sweepLateRentRefunds } from '../modules/payment/cancellation';
import { reconcileSettledBookings } from '../modules/payment/settlement.service';
import type { Deps } from './deps';

/** Publishes every unpublished outbox row to the bus. Returns how many were published. */
export async function drainOutbox(deps: Deps): Promise<number> {
  let total = 0;
  for (;;) {
    const rows = await claimUnpublished(deps.pool, deps.clock.now());
    for (const row of rows) {
      deps.bus.publish({ id: row.message_id, topic: row.topic, key: row.key, payload: row.payload, publishedAt: deps.clock.now() });
    }
    total += rows.length;
    if (rows.length === 0) return total;
  }
}

/** Runs the outbox sweeper and the bus until nothing is left to do (or `maxRounds`). The workers' loop, in-process. */
export async function runWorkers(deps: Deps, opts: { maxRounds?: number } = {}): Promise<void> {
  for (let round = 0; round < (opts.maxRounds ?? 10); round += 1) {
    const published = await drainOutbox(deps);
    const { delivered, failed } = await deps.bus.deliver(deps);
    if (published === 0 && delivered === 0 && failed === 0) return;
  }
}

/** The hourly jobs. */
export async function runScheduledJobs(deps: Deps): Promise<{ reconciled: number; settlementsCaughtUp: number; errors: number }> {
  const result = await reconcileSettledBookings(deps);
  if (result.errors) logger.warn('scheduled reconcile had errors', result);
  const lateRent = await sweepLateRentRefunds(deps);
  const caughtUp = await catchUpSettlements(deps);
  if (caughtUp.errors) logger.warn('settlement catch-up had errors', caughtUp);
  return { reconciled: result.checked, settlementsCaughtUp: caughtUp.applied, errors: lateRent.errors + result.errors + caughtUp.errors };
}

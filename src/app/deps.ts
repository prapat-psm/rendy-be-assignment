import type { Clock } from '../shared/clock';
import { FakeClock } from '../shared/clock';
import type { Pool } from '../infra/db/pool';
import { FakeBus } from '../infra/outbox/bus';
import { FakeProvider } from '../infra/provider/fake-provider';
import { SUBSCRIPTIONS } from './subscriptions';

export type Config = {
  /** Platform fee in basis points of every amount the renter pays or the lender captures. */
  platformFeeBps: number;
  /** Suppress completion notices for settlements closed before this rollout instant. */
  settlementNotificationsFrom?: Date;
};

export type Deps = {
  pool: Pool;
  provider: FakeProvider;
  bus: FakeBus<Deps>;
  clock: Clock;
  config: Config;
};

export function makeDeps(input: { pool: Pool; clock?: Clock; config?: Partial<Config> }): Deps & { clock: Clock } {
  const clock = input.clock ?? new FakeClock();
  const cutoff = process.env.SETTLEMENT_NOTIFICATIONS_FROM;
  const settlementNotificationsFrom = input.config?.settlementNotificationsFrom ?? (cutoff ? new Date(cutoff) : undefined);
  if (settlementNotificationsFrom ? !Number.isFinite(settlementNotificationsFrom.getTime()) : process.env.NODE_ENV === 'production') {
    throw new Error('Set SETTLEMENT_NOTIFICATIONS_FROM to a valid rollout timestamp');
  }
  return {
    pool: input.pool,
    clock,
    provider: new FakeProvider(clock),
    bus: new FakeBus<Deps>(SUBSCRIPTIONS),
    config: { platformFeeBps: 1000, ...input.config, settlementNotificationsFrom },
  };
}

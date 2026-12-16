import { afterAll, beforeAll, expect, it } from 'vitest';
import { drainOutbox } from '../src/app/workers';
import { FakeBus, type BusMessage } from '../src/infra/outbox/bus';
import { enqueue } from '../src/infra/outbox/outbox';
import { createTestEnv, type TestDeps } from '../src/dev/scenario';

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

const payload = (bookingId: string) => ({ bookingId, renterId: 'r', lenderId: 'l', actorId: 'r', activityId: 1, occurredAt: '2026-03-02T03:00:00.000Z' });

it('publishes each outbox row once, in order', async () => {
  await enqueue(deps.pool, { topic: 'booking.requested', key: 'b1', payload: payload('b1'), at: deps.clock.now() });
  await enqueue(deps.pool, { topic: 'booking.requested', key: 'b2', payload: payload('b2'), at: deps.clock.now() });
  expect(await drainOutbox(deps)).toBe(2);
  expect(await drainOutbox(deps)).toBe(0);
  expect(deps.bus.published.slice(-2).map((m) => m.key)).toEqual(['b1', 'b2']);
});

it('a row written in a transaction that rolls back is never published', async () => {
  const client = await deps.pool.connect();
  await client.query('BEGIN');
  await enqueue(client, { topic: 'booking.requested', key: 'gone', payload: payload('gone'), at: deps.clock.now() });
  await client.query('ROLLBACK');
  client.release();
  expect(await drainOutbox(deps)).toBe(0);
});

it('the bus redelivers until the handler succeeds, then parks the message', async () => {
  const seen: string[] = [];
  let failures = 2;
  const bus = new FakeBus<null>(
    [
      {
        name: 'flaky',
        topic: 't',
        handle: async (_d, m: BusMessage) => {
          seen.push(m.id);
          if (failures-- > 0) throw new Error('not yet');
        },
      },
      { name: 'broken', topic: 't', handle: async () => Promise.reject(new Error('always')) },
    ],
    3,
  );
  bus.publish({ id: 'm1', topic: 't', key: 'k', payload: {}, publishedAt: new Date() });
  for (let i = 0; i < 5; i += 1) await bus.deliver(null);
  expect(seen).toEqual(['m1', 'm1', 'm1']);
  expect(bus.deadLetters.map((d) => d.subscription.name)).toEqual(['broken']);
  expect(bus.pending()).toBe(0);
});

it('can deliver a message again, or lose it', async () => {
  const got: string[] = [];
  const bus = new FakeBus<null>([{ name: 'c', topic: 't', handle: async (_d, m) => void got.push(m.id) }]);
  bus.publish({ id: 'a', topic: 't', key: 'k', payload: {}, publishedAt: new Date() });
  bus.publish({ id: 'b', topic: 't', key: 'k', payload: {}, publishedAt: new Date() });
  expect(bus.dropPending((m) => m.id === 'b')).toBe(1);
  await bus.deliver(null);
  bus.redeliver((m) => m.id === 'a');
  await bus.deliver(null);
  expect(got).toEqual(['a', 'a']);
});

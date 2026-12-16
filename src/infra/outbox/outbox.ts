import { randomUUID } from 'node:crypto';
import type { PayloadOf, TopicName } from '../../shared/events';
import type { Queryable } from '../db/pool';

/**
 * Transactional outbox. Write the row with the same client as the change it announces, inside that transaction, and
 * the event exists exactly when the change does. `drainOutbox` (app/workers.ts) publishes rows to the bus later.
 */
export async function enqueue<T extends TopicName>(
  db: Queryable,
  message: { topic: T; key: string; payload: PayloadOf<T>; at: Date },
): Promise<string> {
  const messageId = randomUUID();
  await db.query('INSERT INTO outbox (message_id, topic, key, payload, created_at) VALUES ($1, $2, $3, $4, $5)', [
    messageId,
    message.topic,
    message.key,
    JSON.stringify(message.payload),
    message.at,
  ]);
  return messageId;
}

export type OutboxRow = { id: number; message_id: string; topic: string; key: string; payload: unknown; created_at: Date };

/** Claims up to `limit` unpublished rows and marks them published, oldest first. */
export async function claimUnpublished(db: Queryable, at: Date, limit = 100): Promise<OutboxRow[]> {
  const { rows } = await db.query<OutboxRow>(
    `UPDATE outbox SET published_at = $1
      WHERE id IN (SELECT id FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED)
      RETURNING id, message_id, topic, key, payload, created_at`,
    [at, limit],
  );
  return rows.sort((a, b) => a.id - b.id);
}

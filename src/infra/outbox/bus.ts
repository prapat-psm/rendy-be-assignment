import { logger } from '../logger';

export type BusMessage = { id: string; topic: string; key: string; payload: unknown; publishedAt: Date };

export type Subscription<D> = {
  /** Unique per consumer; a consumer records handled messages under this name. */
  name: string;
  topic: string;
  handle: (deps: D, message: BusMessage) => Promise<unknown>;
};

type Delivery<D> = { message: BusMessage; subscription: Subscription<D>; attempt: number };

/**
 * In-process stand-in for the message bus, with the guarantees of the real one: every subscription gets every message
 * of its topic at least once, in no promised order. A handler that throws is not acknowledged and the message is
 * delivered again on a later round, up to `maxAttempts`, then it is parked in `deadLetters`.
 */
export class FakeBus<D> {
  readonly published: BusMessage[] = [];
  readonly deadLetters: Delivery<D>[] = [];
  private queue: Delivery<D>[] = [];

  constructor(
    private readonly subscriptions: readonly Subscription<D>[],
    private readonly maxAttempts = 5,
  ) {}

  publish(message: BusMessage): void {
    this.published.push(message);
    for (const subscription of this.subscriptions) {
      if (subscription.topic === message.topic) this.queue.push({ message, subscription, attempt: 0 });
    }
  }

  pending(): number {
    return this.queue.length;
  }

  /** Delivers matching messages again, as the real bus does when an ack is lost. Returns how many deliveries were queued. */
  redeliver(filter: (m: BusMessage) => boolean): number {
    let n = 0;
    for (const message of this.published.filter(filter)) {
      for (const subscription of this.subscriptions) {
        if (subscription.topic !== message.topic) continue;
        this.queue.push({ message, subscription, attempt: 0 });
        n += 1;
      }
    }
    return n;
  }

  /** Loses queued deliveries, as when a subscription is misconfigured or a message expires. Returns how many were lost. */
  dropPending(filter: (m: BusMessage) => boolean = () => true): number {
    const before = this.queue.length;
    this.queue = this.queue.filter((d) => !filter(d.message));
    return before - this.queue.length;
  }

  /**
   * One delivery round over everything queued now. `concurrency` > 1 hands several deliveries to handlers at once,
   * which the real bus also does (including two copies of the same message).
   */
  async deliver(deps: D, opts: { concurrency?: number } = {}): Promise<{ delivered: number; failed: number }> {
    const batch = this.queue;
    this.queue = [];
    let delivered = 0;
    let failed = 0;
    const run = async (d: Delivery<D>) => {
      try {
        await d.subscription.handle(deps, d.message);
        delivered += 1;
      } catch (err) {
        failed += 1;
        const next = { ...d, attempt: d.attempt + 1 };
        logger.warn('bus delivery failed', { subscription: d.subscription.name, messageId: d.message.id, attempt: next.attempt, error: String(err) });
        if (next.attempt >= this.maxAttempts) this.deadLetters.push(next);
        else this.queue.push(next);
      }
    };
    const width = Math.max(1, opts.concurrency ?? 1);
    for (let i = 0; i < batch.length; i += width) {
      await Promise.all(batch.slice(i, i + width).map(run));
    }
    return { delivered, failed };
  }
}

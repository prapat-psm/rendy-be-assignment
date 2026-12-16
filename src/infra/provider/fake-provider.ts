import { randomBytes } from 'node:crypto';
import type { Clock } from '../../shared/clock';
import type { Satang } from '../../shared/money';
import type { IntentStatus, PaymentIntent, ProviderEvent, Refund } from './types';

type Gate = { arrived: Promise<void>; arrive: () => void; released: Promise<void>; release: () => void };
export type HeldCall = (() => void) & { arrived: Promise<void> };

export type HoldableMethod =
  | 'createPaymentIntent'
  | 'capturePaymentIntent'
  | 'cancelPaymentIntent'
  | 'createRefund'
  | 'listRefunds'
  | 'refundFeeReturned';

/**
 * In-process payment provider with the behaviour the app depends on: PaymentIntents (automatic, or manual-capture holds),
 * partial capture, refunds with ids `re_...`, a platform (application) fee returned on refunds, and webhook events with
 * whole-second timestamps. Events are queued as the provider would send them; `takeEvents()` hands them over.
 *
 * Partial capture: capturing less than a hold gives back the rest with a Refund object the provider creates itself, with
 * no metadata of ours (this is what the provider does for our account configuration).
 */
export class FakeProvider {
  readonly intents = new Map<string, PaymentIntent>();
  readonly refunds = new Map<string, Refund>();
  /** Refunds the provider created itself for the part of a hold that was not captured. */
  readonly uncapturedRemainders = new Set<string>();
  private feeReturned = new Map<string, Satang>();
  private events: ProviderEvent[] = [];
  private gates = new Map<HoldableMethod, Gate>();

  constructor(private readonly clock: Clock) {}

  /** Ids are random, as the provider's are: their order says nothing about when an object was made. */
  private nextId(prefix: string): string {
    return `${prefix}_${randomBytes(12).toString('base64url')}`;
  }

  /** Pauses the next call of `method` until the returned function is called. `arrived` resolves when the call is waiting. */
  hold(method: HoldableMethod): HeldCall {
    let arrive!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((r) => (arrive = r));
    const released = new Promise<void>((r) => (release = r));
    this.gates.set(method, { arrived, arrive, released, release });
    return Object.assign(() => release(), { arrived });
  }

  private async gate(method: HoldableMethod): Promise<void> {
    const g = this.gates.get(method);
    if (!g) return;
    this.gates.delete(method);
    g.arrive();
    await g.released;
  }

  private emit(type: string, object: PaymentIntent | Refund, created = this.clock.seconds()): void {
    this.events.push({ id: this.nextId('evt'), type, created, data: { object: structuredClone(object) } });
  }

  /** Builds an event for any object, as the provider would send it. */
  emitWebhook(type: string, object: PaymentIntent | Refund, opts: { created?: number } = {}): ProviderEvent {
    return { id: this.nextId('evt'), type, created: opts.created ?? this.clock.seconds(), data: { object: structuredClone(object) } };
  }

  /** Events sent since the last call, in the order the provider sent them. */
  takeEvents(): ProviderEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  async createPaymentIntent(input: {
    amount: Satang;
    captureMethod: 'automatic' | 'manual';
    applicationFeeAmount: Satang | null;
    metadata: Record<string, string>;
  }): Promise<PaymentIntent> {
    await this.gate('createPaymentIntent');
    const pi: PaymentIntent = {
      id: this.nextId('pi'),
      object: 'payment_intent',
      amount: input.amount,
      amountReceived: 0,
      captureMethod: input.captureMethod,
      status: 'requires_payment_method',
      applicationFeeAmount: input.applicationFeeAmount,
      metadata: { ...input.metadata },
      created: this.clock.seconds(),
    };
    this.intents.set(pi.id, pi);
    this.emit('payment_intent.created', pi);
    return structuredClone(pi);
  }

  /**
   * The renter completes checkout. The provider sends `processing` and then the final status, all within the same second.
   */
  async completeCheckout(intentId: string): Promise<PaymentIntent> {
    const pi = this.mustIntent(intentId);
    if (pi.status !== 'requires_payment_method') throw new Error(`checkout on ${pi.id} in status ${pi.status}`);
    pi.status = 'processing';
    this.emit('payment_intent.processing', pi);
    if (pi.captureMethod === 'manual') {
      pi.status = 'requires_capture';
      this.emit('payment_intent.amount_capturable_updated', pi);
    } else {
      pi.status = 'succeeded';
      pi.amountReceived = pi.amount;
      this.emit('payment_intent.succeeded', pi);
    }
    return structuredClone(pi);
  }

  async capturePaymentIntent(input: { intentId: string; amountToCapture: Satang; applicationFeeAmount: Satang | null }): Promise<PaymentIntent> {
    await this.gate('capturePaymentIntent');
    const pi = this.mustIntent(input.intentId);
    if (pi.status !== 'requires_capture') throw new Error(`cannot capture ${pi.id} in status ${pi.status}`);
    if (input.amountToCapture <= 0 || input.amountToCapture > pi.amount) throw new Error(`cannot capture ${input.amountToCapture} of ${pi.amount}`);
    pi.status = 'succeeded';
    pi.amountReceived = input.amountToCapture;
    pi.applicationFeeAmount = input.applicationFeeAmount;
    this.emit('payment_intent.succeeded', pi);
    const rest = pi.amount - input.amountToCapture;
    if (rest > 0) {
      const remainder: Refund = {
        id: this.nextId('re'),
        object: 'refund',
        paymentIntentId: pi.id,
        amount: rest,
        status: 'succeeded',
        metadata: {},
        created: this.clock.seconds(),
      };
      this.refunds.set(remainder.id, remainder);
      this.uncapturedRemainders.add(remainder.id);
      this.feeReturned.set(remainder.id, 0);
      this.emit('refund.created', remainder, this.clock.seconds() + 71);
    }
    return structuredClone(pi);
  }

  async cancelPaymentIntent(input: { intentId: string }): Promise<PaymentIntent> {
    await this.gate('cancelPaymentIntent');
    const pi = this.mustIntent(input.intentId);
    if (pi.status === 'succeeded' || pi.status === 'canceled') throw new Error(`cannot cancel ${pi.id} in status ${pi.status}`);
    pi.status = 'canceled';
    this.emit('payment_intent.canceled', pi);
    return structuredClone(pi);
  }

  /** A refund requested through the API, carrying our metadata. */
  async createRefund(input: { intentId: string; amount: Satang; metadata: Record<string, string> }): Promise<Refund> {
    await this.gate('createRefund');
    return this.refund(input.intentId, input.amount, input.metadata);
  }

  /** Somebody refunds from the provider dashboard: no metadata of ours. */
  async dashboardRefund(intentId: string, amount: Satang): Promise<Refund> {
    return this.refund(intentId, amount, {});
  }

  /** The bank rejects a refund later; its money and its fee go back to the connected account. */
  async failRefund(refundId: string): Promise<Refund> {
    const r = this.refunds.get(refundId);
    if (!r) throw new Error(`no refund ${refundId}`);
    r.status = 'failed';
    this.emit('refund.updated', r);
    return structuredClone(r);
  }

  async listRefunds(intentId: string): Promise<Refund[]> {
    await this.gate('listRefunds');
    return [...this.refunds.values()].filter((r) => r.paymentIntentId === intentId).map((r) => structuredClone(r));
  }

  /** The platform fee the provider gave back with this refund. */
  async refundFeeReturned(refundId: string): Promise<Satang> {
    await this.gate('refundFeeReturned');
    return this.feeReturned.get(refundId) ?? 0;
  }

  async retrievePaymentIntent(intentId: string): Promise<PaymentIntent> {
    return structuredClone(this.mustIntent(intentId));
  }

  private refund(intentId: string, amount: Satang, metadata: Record<string, string>): Refund {
    const pi = this.mustIntent(intentId);
    const live = [...this.refunds.values()].filter(
      (r) => r.paymentIntentId === intentId && !this.uncapturedRemainders.has(r.id) && (r.status === 'succeeded' || r.status === 'pending'),
    );
    const already = live.reduce((s, r) => s + r.amount, 0);
    if (amount <= 0 || already + amount > pi.amountReceived) throw new Error(`refund of ${amount} exceeds what is left on ${pi.id}`);
    const fee = pi.applicationFeeAmount ?? 0;
    const feeBackSoFar = live.reduce((s, r) => s + (this.feeReturned.get(r.id) ?? 0), 0);
    // A share of the fee per refund; the refund that empties the charge returns whatever fee is left.
    const feeBack = already + amount >= pi.amountReceived ? fee - feeBackSoFar : Math.floor((fee * amount) / pi.amountReceived);
    const r: Refund = { id: this.nextId('re'), object: 'refund', paymentIntentId: intentId, amount, status: 'succeeded', metadata: { ...metadata }, created: this.clock.seconds() };
    this.refunds.set(r.id, r);
    this.feeReturned.set(r.id, feeBack);
    this.emit('refund.created', r);
    return structuredClone(r);
  }

  private mustIntent(id: string): PaymentIntent {
    const pi = this.intents.get(id);
    if (!pi) throw new Error(`no payment intent ${id}`);
    return pi;
  }

  /** For tests that need a status the provider does not have yet. */
  setStatus(intentId: string, status: IntentStatus | (string & {})): void {
    this.mustIntent(intentId).status = status;
  }
}

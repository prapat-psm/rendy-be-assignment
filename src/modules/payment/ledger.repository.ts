import { enqueue } from '../../infra/outbox/outbox';
import { Topic } from '../../shared/events';
import type { Deps } from '../../app/deps';
import type { PoolClient, Queryable } from '../../infra/db/pool';
import { logger } from '../../infra/logger';
import type { PaymentIntent, Refund } from '../../infra/provider/types';
import type { Satang } from '../../shared/money';
import { bookingMoney, factsFromIntent, factsFromRefund, holdRemainderFact, isAmbiguousHoldRemainder, isHoldRemainderRefund, type BookingMoney, type LedgerEntry, type LedgerFact, type LedgerKind } from './ledger';
import { isOutsideRefund } from './refund-origin';
import { shouldApplyStatus, statusRank } from './status';

export type ChargePurpose = 'RENT' | 'DEPOSIT' | 'BALANCE';

export type Charge = {
  id: string;
  bookingId: string;
  purpose: ChargePurpose;
  intentId: string;
  amount: Satang;
  status: string;
  statusAt: number | null;
  createdAt: Date;
};

type ChargeRow = { id: string; booking_id: string; purpose: ChargePurpose; intent_id: string; amount: number; status: string; status_at: number | null; created_at: Date };

const toCharge = (r: ChargeRow): Charge => ({
  id: r.id,
  bookingId: r.booking_id,
  purpose: r.purpose,
  intentId: r.intent_id,
  amount: r.amount,
  status: r.status,
  statusAt: r.status_at === null ? null : Number(r.status_at),
  createdAt: r.created_at,
});

export async function chargesOf(db: Queryable, bookingId: string): Promise<Charge[]> {
  const { rows } = await db.query<ChargeRow>(
    `SELECT * FROM payment_charges WHERE booking_id = $1 ORDER BY created_at, array_position(ARRAY['RENT', 'DEPOSIT', 'BALANCE'], purpose), id`,
    [bookingId],
  );
  return rows.map(toCharge);
}

export async function findCharge(db: Queryable, id: string): Promise<Charge | null> {
  const { rows } = await db.query<ChargeRow>('SELECT * FROM payment_charges WHERE id = $1', [id]);
  return rows[0] ? toCharge(rows[0]) : null;
}

export async function lockChargeByIntent(tx: PoolClient, intentId: string): Promise<Charge | null> {
  const { rows } = await tx.query<ChargeRow>('SELECT * FROM payment_charges WHERE intent_id = $1 FOR UPDATE', [intentId]);
  return rows[0] ? toCharge(rows[0]) : null;
}

type EntryRow = { id: number; booking_id: string; intent_id: string; kind: LedgerKind; object_id: string; amount: number; platform_fee: number; occurred_at: Date };

const toEntry = (r: EntryRow): LedgerEntry => ({
  id: Number(r.id),
  bookingId: r.booking_id,
  intentId: r.intent_id,
  kind: r.kind,
  objectId: r.object_id,
  amount: r.amount,
  platformFee: r.platform_fee,
  occurredAt: r.occurred_at,
});

export async function ledgerOf(db: Queryable, bookingId: string): Promise<LedgerEntry[]> {
  const { rows } = await db.query<EntryRow>('SELECT * FROM ledger_entries WHERE booking_id = $1 ORDER BY id', [bookingId]);
  return rows.map(toEntry);
}

export async function intentLedger(db: Queryable, intentId: string): Promise<LedgerEntry[]> {
  const { rows } = await db.query<EntryRow>('SELECT * FROM ledger_entries WHERE intent_id = $1 ORDER BY id', [intentId]);
  return rows.map(toEntry);
}

export async function loadBookingMoney(db: Queryable, bookingId: string): Promise<BookingMoney> {
  return bookingMoney(await ledgerOf(db, bookingId));
}

/** The newest ledger entry id of a booking, 0 when there is none. Settlements remember it as their checkpoint. */
export async function lastLedgerId(db: Queryable, bookingId: string): Promise<number> {
  const { rows } = await db.query<{ id: number | null }>('SELECT max(id) AS id FROM ledger_entries WHERE booking_id = $1', [bookingId]);
  return Number(rows[0]?.id ?? 0);
}

/** The ledger knows this Refund: as money returned, or as the provider's record of a released hold remainder. */
export async function isRefundBooked(db: Queryable, refundId: string): Promise<boolean> {
  const { rowCount } = await db.query(`SELECT 1 FROM ledger_entries WHERE kind IN ('REFUND', 'HOLD_REMAINDER_REFUND') AND object_id = $1`, [refundId]);
  return (rowCount ?? 0) > 0;
}

/** Inserts the facts the ledger does not have yet. Returns the ones inserted. */
async function recordFacts(tx: PoolClient, charge: Charge, facts: LedgerFact[], at: Date): Promise<LedgerFact[]> {
  if (facts.length === 0) return [];
  // Booking takes its row FOR UPDATE when it changes the booking (cancel, accept, ...). Money recorded for a booking
  // holds it FOR SHARE, so the two take turns and each sees the other's committed work.
  await tx.query('SELECT id FROM bookings WHERE id = $1 FOR SHARE', [charge.bookingId]);
  const inserted: LedgerFact[] = [];
  for (const f of facts) {
    const { rowCount } = await tx.query(
      `INSERT INTO ledger_entries (booking_id, intent_id, kind, object_id, amount, platform_fee, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (kind, object_id) DO NOTHING`,
      [charge.bookingId, f.intentId, f.kind, f.objectId, f.amount, f.platformFee, at],
    );
    if (rowCount) inserted.push(f);
  }
  return inserted;
}

/**
 * Applies a PaymentIntent snapshot (from a webhook or an API response): moves the status projection if the snapshot is
 * newer, and records the money facts it proves. `at` is the provider time of the snapshot, in whole seconds.
 */
export async function applyPaymentIntent(
  tx: PoolClient,
  pi: PaymentIntent,
  at: number,
  opts: {
    source?: 'webhook' | 'provider_read';
    /** Observation time for facts discovered without a provider event timestamp. */
    observedAt?: Date;
    /**
     * Compare-and-set for a provider read: the status the caller saw before the network call. If the locked row has
     * moved since (a webhook landed meanwhile), the read is older than the row and its status is not applied.
     */
    expected?: { status: string; statusAt: number | null };
  } = {},
): Promise<{ bookingId: string; inserted: LedgerFact[]; moved?: boolean } | null> {
  const charge = await lockChargeByIntent(tx, pi.id);
  if (!charge) return null;
  const moved = opts.expected !== undefined && (charge.status !== opts.expected.status || charge.statusAt !== opts.expected.statusAt);
  if (moved) logger.info('provider read skipped: status changed while reading', { chargeId: charge.id, now: charge.status, read: pi.status });
  if (!moved && shouldApplyStatus({ currentStatus: charge.status, currentAt: charge.statusAt, incomingStatus: pi.status, incomingAt: at, source: opts.source })) {
    if (statusRank(pi.status) < statusRank(charge.status)) {
      // A provider read moving the status back is expected (it corrects a stale projection); a webhook doing it is not.
      const log = opts.source === 'provider_read' ? logger.info : logger.warn;
      log('payment status moved backwards', { chargeId: charge.id, from: charge.status, to: pi.status, at, source: opts.source ?? 'webhook' });
    }
    await tx.query('UPDATE payment_charges SET status = $2, status_at = $3 WHERE id = $1', [charge.id, pi.status, at]);
  } else if (!moved && opts.source !== 'provider_read' && charge.statusAt === at && statusRank(pi.status) < statusRank(charge.status)) {
    logger.info('ignored same-second payment status regression', { chargeId: charge.id, from: charge.status, to: pi.status, at });
  }
  const holdKnown = (await intentLedger(tx, pi.id)).some((e) => e.kind === 'HOLD_PLACED');
  const factAt = opts.observedAt ?? new Date(at * 1000);
  const inserted = await recordFacts(tx, charge, factsFromIntent(pi, { holdKnown }), factAt);
  if (charge.purpose === 'RENT' && inserted.some((fact) => fact.kind === 'PAYMENT')) {
    // recordFacts still holds the booking lock. A committed cancel here won the race with payment.
    const cancelled = await tx.query("SELECT 1 FROM booking_activities WHERE booking_id = $1 AND type = 'cancel' LIMIT 1", [charge.bookingId]);
    if (cancelled.rowCount) {
      await enqueue(tx, { topic: Topic.LateRentPayment, key: charge.bookingId,
        payload: { bookingId: charge.bookingId, intentId: pi.id }, at: factAt });
    }
  }
  return { bookingId: charge.bookingId, inserted, moved };
}

export type RefundApplication =
  | { status: 'applied'; bookingId: string; inserted: LedgerFact[] }
  /** The refund is for a PaymentIntent we never created. */
  | { status: 'parent_missing' }
  /** Nothing captured on the PaymentIntent in the ledger yet (events arrive in any order): try again later. */
  | { status: 'capture_pending' }
  | { status: 'ignored' };

/**
 * Records a Refund. `providerFee` is the platform fee the provider says it gave back with it, read before the transaction
 * (`providerFeeReturned`). Without it the provider's rule is applied to the refunds the ledger already has.
 */
export async function applyRefund(tx: PoolClient, deps: Pick<Deps, 'clock'>, refund: Refund, at: number, providerFee?: Satang): Promise<RefundApplication> {
  if (!refund.paymentIntentId) return { status: 'ignored' };
  const charge = await lockChargeByIntent(tx, refund.paymentIntentId);
  if (!charge) return { status: 'parent_missing' };

  const entries = await intentLedger(tx, refund.paymentIntentId);
  const taken = entries.filter((e) => e.kind === 'PAYMENT' || e.kind === 'HOLD_CAPTURED');
  const captured = taken.reduce((s, e) => s + e.amount, 0);
  const fee = taken.reduce((s, e) => s + e.platformFee, 0);
  // Known means booked either way, as isRefundBooked says. A refund already recorded as the hold remainder stays that:
  // it never moved money, so a later status (failed, canceled) has nothing to reverse.
  if (entries.some((e) => e.kind === 'HOLD_REMAINDER_REFUND' && e.objectId === refund.id)) {
    return { status: 'applied', bookingId: charge.bookingId, inserted: [] };
  }
  const recorded = entries.find((e) => e.kind === 'REFUND' && e.objectId === refund.id);
  const refundKnown = recorded !== undefined;
  if (captured === 0 && !refundKnown) return { status: 'capture_pending' };

  // A released hold carries no fee. If an actual refund could also round to zero,
  // keep it as money returned and let the outside-refund alert reach ops.
  const distinguishable = captured < refund.amount || (providerFee === 0 && fee * refund.amount >= captured);
  if (!refundKnown && distinguishable && isHoldRemainderRefund(refund, entries)) {
    // Not money back to the renter: the released part of a partial capture, already in the ledger as HOLD_RELEASED.
    // Settlement normally records it right after the capture; reaching here means this is a guess from amount and time.
    const inserted = await recordFacts(tx, charge, [holdRemainderFact(refund)], new Date(at * 1000));
    if (inserted.length) {
      // Logged so a wrong match (a dashboard refund of the same amount) can be found and corrected later.
      logger.warn('refund recorded as the uncaptured remainder of a hold', { refundId: refund.id, bookingId: charge.bookingId, intentId: refund.paymentIntentId, amount: refund.amount, created: refund.created });
      if (isAmbiguousHoldRemainder(refund, entries)) {
        // A dashboard refund could look exactly like this one: ops checks it rather than money going missing quietly.
        await recordOutsideRefund(tx, deps, charge.bookingId, refund);
      }
    }
    return { status: 'applied', bookingId: charge.bookingId, inserted };
  }

  // Refunds already live on the charge, this one excluded: recorded and not reversed.
  const reversed = new Set(entries.filter((e) => e.kind === 'REFUND_REVERSED').map((e) => e.objectId));
  const live = entries.filter((e) => e.kind === 'REFUND' && e.objectId !== refund.id && !reversed.has(e.objectId));
  // Before BE-3, a released hold could also appear as a zero-fee REFUND. Exclude at most one
  // such entry when a real refund of that size would necessarily have returned a positive fee.
  const released = entries.find((e) => e.kind === 'HOLD_RELEASED')?.amount ?? 0;
  const remainder = captured > 0 && fee * released >= captured
    ? live.find((e) => e.amount === released && e.platformFee === 0)
    : undefined;
  const refundedSoFar = live.reduce((s, e) => s + e.amount, 0) - (remainder?.amount ?? 0);
  const feeReturnedSoFar = live.reduce((s, e) => s + e.platformFee, 0);
  if (feeReturnedSoFar > fee) {
    // Cannot happen if every refund was recorded with the provider's figure; seen only with data recorded by an older rule.
    logger.warn('ledger shows more platform fee returned than taken', { intentId: refund.paymentIntentId, refundId: refund.id, fee, feeReturnedSoFar });
  }

  let facts = factsFromRefund(refund, { captured, fee, refundedSoFar, feeReturnedSoFar }, { refundKnown, returnedFee: recorded?.platformFee });
  if (providerFee !== undefined && !recorded && (providerFee < 0 || providerFee > fee - feeReturnedSoFar)) {
    // The provider is the source of truth for money it moved, so its figure is still recorded; this flags it for ops.
    logger.warn('provider reports a refund fee outside what is left to return', {
      intentId: refund.paymentIntentId,
      refundId: refund.id,
      providerFee,
      feeLeft: fee - feeReturnedSoFar,
    });
  }
  if (providerFee !== undefined) facts = facts.map((f) => (f.kind === 'REFUND' ? { ...f, platformFee: providerFee } : f));
  const inserted = await recordFacts(tx, charge, facts, new Date(at * 1000));

  if (inserted.some((f) => f.kind === 'REFUND') && isOutsideRefund(refund.metadata)) await recordOutsideRefund(tx, deps, charge.bookingId, refund);
  return { status: 'applied', bookingId: charge.bookingId, inserted };
}

/**
 * The platform fee the provider says it returned with a refund, read before recording it: which refund emptied the charge
 * depends on the order refunds reached the provider, which the ledger cannot always know. With `fallback` a failed read
 * gives `undefined` (the ledger then applies the provider's rule) instead of throwing, for use right after our own
 * refund, when the money has already moved and the refund must be recorded anyway.
 */
export async function providerFeeReturned(deps: Pick<Deps, 'provider'>, refund: Refund, opts: { fallback?: boolean } = {}): Promise<Satang | undefined> {
  if (refund.status !== 'succeeded' && refund.status !== 'pending') return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('refund fee lookup timed out')), 5_000);
    });
    return await Promise.race([deps.provider.refundFeeReturned(refund.id), timeout]);
  } catch (err) {
    if (!opts.fallback) throw err;
    logger.warn('could not read the fee returned with a refund; applying the provider rule', { refundId: refund.id, error: String(err) });
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Ops reviews refunds made outside the app. */
async function recordOutsideRefund(tx: PoolClient, deps: Pick<Deps, 'clock'>, bookingId: string, refund: Refund): Promise<void> {
  await tx.query(
    `INSERT INTO outside_refunds (refund_id, booking_id, intent_id, amount, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
    [refund.id, bookingId, refund.paymentIntentId, refund.amount, deps.clock.now()],
  );
  logger.warn('refund made outside the app', { refundId: refund.id, bookingId, amount: refund.amount });
}

/**
 * Right after our own partial capture: the provider has just created its Refund for the uncaptured rest of the hold.
 * Record it from the provider's list, so it never depends on the amount-and-time guess when its webhook arrives.
 * Only a live Refund with none of our metadata and exactly the released amount qualifies, and only if there is one.
 */
export async function recordHoldRemainderFromProvider(tx: PoolClient, pi: PaymentIntent, refunds: readonly Refund[], at: number): Promise<LedgerFact[]> {
  const rest = pi.amount - pi.amountReceived;
  if (pi.captureMethod !== 'manual' || pi.status !== 'succeeded' || rest <= 0) return [];
  const candidates = refunds.filter(
    (r) => r.paymentIntentId === pi.id && r.amount === rest && isOutsideRefund(r.metadata) && (r.status === 'succeeded' || r.status === 'pending'),
  );
  if (candidates.length !== 1) {
    logger.warn('unexpected hold remainder candidate count', { intentId: pi.id, count: candidates.length });
    return [];
  }
  const charge = await lockChargeByIntent(tx, pi.id);
  if (!charge) return [];
  const entries = await intentLedger(tx, pi.id);
  const remainder = candidates[0]!;
  // One remainder per hold, and never re-label a refund already booked as money.
  if (entries.some((e) => e.kind === 'HOLD_REMAINDER_REFUND' && e.objectId !== remainder.id)) return [];
  if (entries.some((e) => e.kind === 'REFUND' && e.objectId === remainder.id)) return [];
  return recordFacts(tx, charge, [holdRemainderFact(remainder)], new Date(at * 1000));
}

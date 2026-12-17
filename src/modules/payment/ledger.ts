import type { Satang } from '../../shared/money';
import { proportionalFee } from './fees';
import { isOutsideRefund } from './refund-origin';

/**
 * Money facts. Each is something that happened at the provider, recorded once, never edited. Uniqueness is
 * (kind, objectId), so the same fact can come from a webhook, a redelivered webhook, or an API response and is still
 * stored once. Order of arrival does not matter.
 */
export type LedgerKind =
  | 'PAYMENT' //          money taken by an automatic-capture PaymentIntent
  | 'HOLD_PLACED' //      deposit authorised on the card (not money yet)
  | 'HOLD_CAPTURED' //    part or all of a hold taken as payment
  | 'HOLD_RELEASED' //    part or all of a hold let go
  | 'REFUND' //           money returned to the renter
  | 'REFUND_REVERSED' // a refund that later failed or was cancelled
  | 'HOLD_REMAINDER_REFUND'; // the provider's own Refund object for the uncaptured part of a hold: no money, HOLD_RELEASED has it

export type LedgerFact = {
  kind: LedgerKind;
  /** The provider object the fact is about: the PaymentIntent id, or the Refund id. */
  objectId: string;
  intentId: string;
  amount: Satang;
  /** Platform fee taken (PAYMENT, HOLD_CAPTURED) or given back (REFUND) or taken again (REFUND_REVERSED). */
  platformFee: Satang;
};

export type LedgerEntry = LedgerFact & { id: number; bookingId: string; occurredAt: Date };

/** The parts of a PaymentIntent snapshot the ledger reads. */
export type IntentSnapshot = {
  id: string;
  captureMethod: 'automatic' | 'manual';
  status: string;
  amount: Satang;
  amountReceived: Satang;
  applicationFeeAmount: Satang | null;
};

/** Every fact a PaymentIntent snapshot proves, from that snapshot alone. */
export function factsFromIntent(pi: IntentSnapshot, opts: { holdKnown: boolean }): LedgerFact[] {
  const base = { objectId: pi.id, intentId: pi.id };
  const fee = Math.min(pi.applicationFeeAmount ?? 0, pi.amountReceived);
  if (pi.captureMethod === 'automatic') {
    return pi.status === 'succeeded' && pi.amountReceived > 0 ? [{ ...base, kind: 'PAYMENT', amount: pi.amountReceived, platformFee: fee }] : [];
  }
  switch (pi.status) {
    case 'requires_capture':
      return pi.amount > 0 ? [{ ...base, kind: 'HOLD_PLACED', amount: pi.amount, platformFee: 0 }] : [];
    case 'succeeded': {
      const facts: LedgerFact[] = [
        { ...base, kind: 'HOLD_PLACED', amount: pi.amount, platformFee: 0 },
        { ...base, kind: 'HOLD_CAPTURED', amount: pi.amountReceived, platformFee: fee },
        { ...base, kind: 'HOLD_RELEASED', amount: pi.amount - pi.amountReceived, platformFee: 0 },
      ];
      return facts.filter((f) => f.amount > 0);
    }
    case 'canceled':
      return opts.holdKnown && pi.amount > 0 ? [{ ...base, kind: 'HOLD_RELEASED', amount: pi.amount, platformFee: 0 }] : [];
    default:
      return [];
  }
}

export type RefundSnapshot = { id: string; paymentIntentId: string; status: string; amount: Satang; metadata?: Record<string, string> | null; created?: number };

/**
 * How far apart (seconds) the capture and the provider's remainder Refund may be, either way. The provider creates the
 * remainder in the capture call itself (its webhook is what comes ~71 s later). Our record of the capture is the
 * provider's event time or our clock right after the API call returns, so a few seconds either side; 60 s leaves room
 * for a slow call while keeping a hand-made dashboard refund of the same amount unlikely to fall inside.
 */
export const HOLD_REMAINDER_WINDOW_SECONDS = 60;

/**
 * Is this Refund the provider's own record of the uncaptured part of a partly captured hold?
 *
 * With some account configurations the provider answers a partial capture with a Refund object for the rest of the
 * hold, without our metadata. That money never left the renter's card; the ledger already has it as HOLD_RELEASED
 * (from the captured PaymentIntent). Booking it as a REFUND counts it twice: net paid goes down by the released amount,
 * the settlement sees a balance due, and ops gets an outside-refund alert.
 *
 * It is recognised by what only that object has together: no metadata of ours, on a hold whose capture the ledger
 * knows, for exactly the released amount, created at the capture (a dashboard refund of the same amount days later is
 * still an outside refund), still live (not failed or cancelled), and only one per hold.
 *
 * Known limitation: a dashboard refund of exactly the released amount within the window is taken for the remainder.
 * That needs captured >= released and a refund within a minute of settlement; each match is logged with a warning.
 */
export function isHoldRemainderRefund(refund: RefundSnapshot, intentEntries: readonly LedgerEntry[]): boolean {
  if (!isOutsideRefund(refund.metadata)) return false;
  if (refund.status !== 'succeeded' && refund.status !== 'pending') return false;
  const of = (kind: LedgerKind) => intentEntries.filter((e) => e.kind === kind && e.intentId === refund.paymentIntentId);
  const captured = of('HOLD_CAPTURED')[0];
  const released = of('HOLD_RELEASED')[0];
  if (!captured || !released || of('HOLD_PLACED').length === 0) return false;
  if (refund.amount !== released.amount) return false;
  if (of('HOLD_REMAINDER_REFUND').some((e) => e.objectId !== refund.id)) return false;
  if (refund.created === undefined) return false;
  const capturedAt = Math.floor(captured.occurredAt.getTime() / 1000);
  return Math.abs(refund.created - capturedAt) <= HOLD_REMAINDER_WINDOW_SECONDS;
}

/**
 * When the remainder rule could also match a dashboard refund: one of the same amount needs captured >= released (a
 * refund cannot exceed what was captured). Only the webhook fallback guesses; settlement records the remainder from the
 * provider right after its own capture.
 */
export function isAmbiguousHoldRemainder(refund: RefundSnapshot, intentEntries: readonly LedgerEntry[]): boolean {
  const captured = intentEntries.filter((e) => e.kind === 'HOLD_CAPTURED' && e.intentId === refund.paymentIntentId).reduce((s, e) => s + e.amount, 0);
  return captured >= refund.amount;
}

/** The fact recorded for a hold remainder Refund: it marks the Refund as known and moves no money. */
export function holdRemainderFact(refund: RefundSnapshot): LedgerFact {
  return { kind: 'HOLD_REMAINDER_REFUND', objectId: refund.id, intentId: refund.paymentIntentId, amount: refund.amount, platformFee: 0 };
}

/**
 * The charge a refund is on: what was captured and the fee taken, plus the refunds already live on it (recorded, not
 * reversed, this one excluded) and the fee they returned.
 */
export type RefundCharge = { captured: Satang; fee: Satang; refundedSoFar?: Satang; feeReturnedSoFar?: Satang };

/**
 * The fee the provider returns with a refund: a proportional share rounded down, except that the refund that fully
 * refunds the charge returns whatever fee remains.
 */
export function feeReturnedByRefund(charge: RefundCharge, amount: Satang): Satang {
  const refundedSoFar = charge.refundedSoFar ?? 0;
  const feeReturnedSoFar = charge.feeReturnedSoFar ?? 0;
  // Never negative. feeReturnedSoFar > fee means the ledger is already inconsistent; applyRefund logs that.
  if (charge.captured > 0 && refundedSoFar + amount >= charge.captured) return Math.max(0, charge.fee - feeReturnedSoFar);
  return proportionalFee(charge.fee, charge.captured, amount);
}

/**
 * Facts proven by a Refund, given the charge it is on. A reversal takes back exactly the fee the refund returned
 * (`returnedFee`, from its REFUND entry): that is what the provider takes back when a refund fails.
 */
export function factsFromRefund(
  refund: RefundSnapshot,
  charge: RefundCharge,
  opts: { refundKnown: boolean; returnedFee?: Satang },
): LedgerFact[] {
  const base = { objectId: refund.id, intentId: refund.paymentIntentId };
  const feeBack = feeReturnedByRefund(charge, refund.amount);
  if (refund.status === 'succeeded' || refund.status === 'pending') {
    // The provider takes the money back from the lender when the refund is created; pending counts, and is reversed if it fails.
    return refund.amount > 0 ? [{ ...base, kind: 'REFUND', amount: refund.amount, platformFee: feeBack }] : [];
  }
  if ((refund.status === 'failed' || refund.status === 'canceled') && opts.refundKnown) {
    return [{ ...base, kind: 'REFUND_REVERSED', amount: refund.amount, platformFee: opts.returnedFee ?? feeBack }];
  }
  return [];
}

export type ChargeMoney = {
  intentId: string;
  captured: Satang;
  refunded: Satang;
  /** Platform fee given back by this charge's refunds. */
  refundedFee: Satang;
  fee: Satang;
  refundable: Satang;
};

export type BookingMoney = {
  /** Payments plus captured deposits. */
  paid: Satang;
  refunded: Satang;
  /** paid - refunded: what counts against the bill. */
  netPaid: Satang;
  /** Platform fee kept: taken minus given back. Lender-only information. */
  platformFee: Satang;
  deposit: { placed: Satang; captured: Satang; released: Satang; held: Satang };
  charges: ChargeMoney[];
};

const signed = (kind: LedgerKind) => (kind === 'REFUND_REVERSED' ? -1 : 1);

/** Folds a booking's ledger into its money. */
export function bookingMoney(entries: readonly LedgerFact[]): BookingMoney {
  const byIntent = new Map<string, ChargeMoney>();
  const deposit = { placed: 0, captured: 0, released: 0, held: 0 };
  for (const e of entries) {
    const c = byIntent.get(e.intentId) ?? { intentId: e.intentId, captured: 0, refunded: 0, refundedFee: 0, fee: 0, refundable: 0 };
    byIntent.set(e.intentId, c);
    switch (e.kind) {
      case 'PAYMENT':
        c.captured += e.amount;
        c.fee += e.platformFee;
        break;
      case 'HOLD_CAPTURED':
        c.captured += e.amount;
        c.fee += e.platformFee;
        deposit.captured += e.amount;
        break;
      case 'HOLD_PLACED':
        deposit.placed += e.amount;
        break;
      case 'HOLD_RELEASED':
        deposit.released += e.amount;
        break;
      case 'REFUND':
      case 'REFUND_REVERSED':
        c.refunded += signed(e.kind) * e.amount;
        c.refundedFee += signed(e.kind) * e.platformFee;
        break;
    }
  }
  const charges = [...byIntent.values()].map((c) => ({ ...c, refundable: Math.max(0, c.captured - c.refunded) }));
  const paid = charges.reduce((s, c) => s + c.captured, 0);
  const refunded = charges.reduce((s, c) => s + c.refunded, 0);
  deposit.held = Math.max(0, deposit.placed - deposit.captured - deposit.released);
  return {
    paid,
    refunded,
    netPaid: paid - refunded,
    platformFee: charges.reduce((s, c) => s + c.fee - c.refundedFee, 0),
    deposit,
    charges: charges.filter((c) => c.captured > 0 || c.refunded !== 0),
  };
}

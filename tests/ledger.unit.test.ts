import { describe, expect, it } from 'vitest';
import { bookingMoney, factsFromIntent, factsFromRefund, feeReturnedByRefund, type LedgerFact } from '../src/modules/payment/ledger';

const hold = { id: 'pi_h', captureMethod: 'manual' as const, amount: 100_000, applicationFeeAmount: null };

describe('factsFromIntent', () => {
  it('records a payment with its fee', () => {
    const facts = factsFromIntent({ id: 'pi_1', captureMethod: 'automatic', status: 'succeeded', amount: 25_000, amountReceived: 25_000, applicationFeeAmount: 2_500 }, { holdKnown: false });
    expect(facts).toEqual([{ kind: 'PAYMENT', objectId: 'pi_1', intentId: 'pi_1', amount: 25_000, platformFee: 2_500 }]);
  });

  it('records nothing while a payment is processing', () => {
    expect(factsFromIntent({ id: 'pi_1', captureMethod: 'automatic', status: 'processing', amount: 25_000, amountReceived: 0, applicationFeeAmount: 2_500 }, { holdKnown: false })).toEqual([]);
  });

  it('splits a partly captured hold into captured and released', () => {
    const facts = factsFromIntent({ ...hold, status: 'succeeded', amountReceived: 30_000, applicationFeeAmount: 3_000 }, { holdKnown: true });
    expect(facts.map((f) => [f.kind, f.amount, f.platformFee])).toEqual([
      ['HOLD_PLACED', 100_000, 0],
      ['HOLD_CAPTURED', 30_000, 3_000],
      ['HOLD_RELEASED', 70_000, 0],
    ]);
  });

  it('releases a cancelled hold only if it was placed', () => {
    expect(factsFromIntent({ ...hold, status: 'canceled', amountReceived: 0 }, { holdKnown: true }).map((f) => f.kind)).toEqual(['HOLD_RELEASED']);
    expect(factsFromIntent({ ...hold, status: 'canceled', amountReceived: 0 }, { holdKnown: false })).toEqual([]);
  });
});

describe('factsFromRefund', () => {
  it('gives back the fee of a full refund', () => {
    const [fact] = factsFromRefund({ id: 're_1', paymentIntentId: 'pi_1', status: 'succeeded', amount: 10_000 }, { captured: 10_000, fee: 1_000 }, { refundKnown: false });
    expect(fact).toMatchObject({ kind: 'REFUND', amount: 10_000, platformFee: 1_000 });
  });

  it('reverses a known refund that failed', () => {
    const facts = factsFromRefund({ id: 're_1', paymentIntentId: 'pi_1', status: 'failed', amount: 5_000 }, { captured: 10_000, fee: 1_000 }, { refundKnown: true });
    expect(facts).toEqual([{ kind: 'REFUND_REVERSED', objectId: 're_1', intentId: 'pi_1', amount: 5_000, platformFee: 500 }]);
  });
});

describe('factsFromRefund: the fee the provider returns (BE-4)', () => {
  const refundOf = (id: string, amount: number) => ({ id, paymentIntentId: 'pi_1', status: 'succeeded', amount });
  const charge = { captured: 10_001, fee: 1_000 };

  it('a partial refund returns its proportional share, rounded down', () => {
    const [fact] = factsFromRefund(refundOf('re_1', 3_333), charge, { refundKnown: false });
    expect(fact?.platformFee).toBe(333);
  });

  it('the refund that fully refunds the charge returns whatever fee remains', () => {
    const [fact] = factsFromRefund(refundOf('re_3', 3_335), { ...charge, refundedSoFar: 6_666, feeReturnedSoFar: 666 }, { refundKnown: false });
    expect(fact?.platformFee).toBe(334);
  });

  it('a failed refund takes back exactly the fee it returned, whatever else is live on the charge now', () => {
    // re_3 emptied the charge and returned 334; the refunds it was recorded after have since failed themselves.
    const failed = { ...refundOf('re_3', 3_335), status: 'failed' };
    const facts = factsFromRefund(failed, charge, { refundKnown: true, returnedFee: 334 });
    expect(facts).toEqual([{ kind: 'REFUND_REVERSED', objectId: 're_3', intentId: 'pi_1', amount: 3_335, platformFee: 334 }]);
  });
});

describe('feeReturnedByRefund edge cases', () => {
  it('returns nothing when nothing was captured or the amount is zero', () => {
    expect(feeReturnedByRefund({ captured: 0, fee: 0 }, 100)).toBe(0);
    expect(feeReturnedByRefund({ captured: 10_000, fee: 1_000 }, 0)).toBe(0);
  });

  it('a single full refund, or one that goes past what is left, returns all the remaining fee', () => {
    expect(feeReturnedByRefund({ captured: 10_000, fee: 1_000 }, 10_000)).toBe(1_000);
    expect(feeReturnedByRefund({ captured: 10_000, fee: 1_000, refundedSoFar: 9_000, feeReturnedSoFar: 900 }, 5_000)).toBe(100);
  });

  it('never returns a negative fee, even when the ledger already shows too much returned (applyRefund warns)', () => {
    expect(feeReturnedByRefund({ captured: 10_000, fee: 1_000, refundedSoFar: 5_000, feeReturnedSoFar: 1_001 }, 5_000)).toBe(0);
  });
});

describe('bookingMoney', () => {
  it('nets payments, captures and refunds', () => {
    const facts: LedgerFact[] = [
      { kind: 'PAYMENT', objectId: 'pi_r', intentId: 'pi_r', amount: 25_000, platformFee: 2_500 },
      { kind: 'HOLD_PLACED', objectId: 'pi_h', intentId: 'pi_h', amount: 100_000, platformFee: 0 },
      { kind: 'HOLD_CAPTURED', objectId: 'pi_h', intentId: 'pi_h', amount: 30_000, platformFee: 3_000 },
      { kind: 'HOLD_RELEASED', objectId: 'pi_h', intentId: 'pi_h', amount: 70_000, platformFee: 0 },
      { kind: 'REFUND', objectId: 're_1', intentId: 'pi_r', amount: 5_000, platformFee: 500 },
    ];
    const money = bookingMoney(facts);
    expect([money.paid, money.refunded, money.netPaid, money.platformFee]).toEqual([55_000, 5_000, 50_000, 5_000]);
    expect(money.deposit).toEqual({ placed: 100_000, captured: 30_000, released: 70_000, held: 0 });
    expect(money.charges.find((c) => c.intentId === 'pi_r')?.refundable).toBe(20_000);
  });
});

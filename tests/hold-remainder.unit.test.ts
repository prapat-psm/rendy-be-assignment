import { describe, expect, it } from 'vitest';
import { bookingMoney, HOLD_REMAINDER_WINDOW_SECONDS, holdRemainderFact, isHoldRemainderRefund, type LedgerEntry, type LedgerFact } from '../src/modules/payment/ledger';

const T = 1_772_420_400; // capture time, whole seconds
let n = 0;
const entry = (f: Omit<LedgerFact, 'intentId' | 'platformFee'> & { platformFee?: number; at?: number }): LedgerEntry => ({
  id: ++n,
  bookingId: 'bk_1',
  intentId: 'pi_h',
  platformFee: 0,
  occurredAt: new Date((f.at ?? T) * 1000),
  ...f,
});
const partlyCaptured = [
  entry({ kind: 'HOLD_PLACED', objectId: 'pi_h', amount: 100_000, at: T - 86_400 }),
  entry({ kind: 'HOLD_CAPTURED', objectId: 'pi_h', amount: 30_000, platformFee: 3_000 }),
  entry({ kind: 'HOLD_RELEASED', objectId: 'pi_h', amount: 70_000 }),
];
const remainder = { id: 're_rest', paymentIntentId: 'pi_h', status: 'succeeded', amount: 70_000, metadata: {}, created: T };

describe('isHoldRemainderRefund', () => {
  it('recognises the provider refund for the released part of a partial capture', () => {
    expect(isHoldRemainderRefund(remainder, partlyCaptured)).toBe(true);
    expect(isHoldRemainderRefund({ ...remainder, created: T + 30 }, partlyCaptured)).toBe(true);
  });

  it('a refund of ours is never the remainder', () => {
    expect(isHoldRemainderRefund({ ...remainder, metadata: { lendlotSettlementId: 'stl_1' } }, partlyCaptured)).toBe(false);
    expect(isHoldRemainderRefund({ ...remainder, metadata: { lendlotRequestedBy: 'u_lender' } }, partlyCaptured)).toBe(false);
  });

  it('a different amount, or a refund long after the capture, is an outside refund', () => {
    expect(isHoldRemainderRefund({ ...remainder, amount: 10_000 }, partlyCaptured)).toBe(false);
    expect(isHoldRemainderRefund({ ...remainder, created: T + 3_600 }, partlyCaptured)).toBe(false);
  });

  it('the window around the capture is 60 s either side, inclusive', () => {
    expect(HOLD_REMAINDER_WINDOW_SECONDS).toBe(60);
    expect(isHoldRemainderRefund({ ...remainder, created: T + 60 }, partlyCaptured)).toBe(true);
    expect(isHoldRemainderRefund({ ...remainder, created: T + 61 }, partlyCaptured)).toBe(false);
    // our record of the capture can be a few seconds after the provider made the remainder in the same call
    expect(isHoldRemainderRefund({ ...remainder, created: T - 60 }, partlyCaptured)).toBe(true);
    expect(isHoldRemainderRefund({ ...remainder, created: T - 61 }, partlyCaptured)).toBe(false);
  });

  it('known limitation: a dashboard refund of exactly the released amount within the window is taken for the remainder', () => {
    // Only possible when captured >= released (deposit at most twice the deduction). It is logged with a warning.
    const half = [
      entry({ kind: 'HOLD_PLACED', objectId: 'pi_h', amount: 60_000, at: T - 86_400 }),
      entry({ kind: 'HOLD_CAPTURED', objectId: 'pi_h', amount: 30_000, platformFee: 3_000 }),
      entry({ kind: 'HOLD_RELEASED', objectId: 'pi_h', amount: 30_000 }),
    ];
    expect(isHoldRemainderRefund({ ...remainder, amount: 30_000, created: T + 30 }, half)).toBe(true);
  });

  it('a failed or cancelled refund is never taken for the remainder', () => {
    expect(isHoldRemainderRefund({ ...remainder, status: 'pending' }, partlyCaptured)).toBe(true);
    expect(isHoldRemainderRefund({ ...remainder, status: 'failed' }, partlyCaptured)).toBe(false);
    expect(isHoldRemainderRefund({ ...remainder, status: 'canceled' }, partlyCaptured)).toBe(false);
  });

  it('needs the capture in the ledger, on a hold', () => {
    expect(isHoldRemainderRefund(remainder, partlyCaptured.slice(0, 1))).toBe(false);
    const payment = [entry({ kind: 'PAYMENT', objectId: 'pi_h', amount: 70_000 })];
    expect(isHoldRemainderRefund(remainder, payment)).toBe(false);
  });

  it('there is only one remainder per hold', () => {
    const known = [...partlyCaptured, entry({ ...holdRemainderFact(remainder) })];
    expect(isHoldRemainderRefund(remainder, known)).toBe(true);
    expect(isHoldRemainderRefund({ ...remainder, id: 're_other' }, known)).toBe(false);
  });
});

it('a recorded remainder moves no money', () => {
  const money = bookingMoney([...partlyCaptured, holdRemainderFact(remainder)]);
  expect([money.paid, money.refunded, money.netPaid, money.platformFee]).toEqual([30_000, 0, 30_000, 3_000]);
  expect(money.deposit).toEqual({ placed: 100_000, captured: 30_000, released: 70_000, held: 0 });
});

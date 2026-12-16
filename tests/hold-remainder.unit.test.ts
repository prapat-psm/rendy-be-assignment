import { describe, expect, it } from 'vitest';
import { bookingMoney, holdRemainderFact, isHoldRemainderRefund, type LedgerEntry, type LedgerFact } from '../src/modules/payment/ledger';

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
    expect(isHoldRemainderRefund({ ...remainder, created: T + 71 }, partlyCaptured)).toBe(true);
  });

  it('a refund of ours is never the remainder', () => {
    expect(isHoldRemainderRefund({ ...remainder, metadata: { lendlotSettlementId: 'stl_1' } }, partlyCaptured)).toBe(false);
    expect(isHoldRemainderRefund({ ...remainder, metadata: { lendlotRequestedBy: 'u_lender' } }, partlyCaptured)).toBe(false);
  });

  it('a different amount, or a refund long after the capture, is an outside refund', () => {
    expect(isHoldRemainderRefund({ ...remainder, amount: 10_000 }, partlyCaptured)).toBe(false);
    expect(isHoldRemainderRefund({ ...remainder, created: T + 3_600 }, partlyCaptured)).toBe(false);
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

import { expect, it } from 'vitest';
import { planSettlement } from '../src/modules/payment/settlement-plan';

it('releases the hold when the bill is paid', () => {
  const plan = planSettlement({ chargesTotal: 25_000, netPaid: 25_000, holds: [{ intentId: 'pi_h', amount: 100_000 }], refundable: [] });
  expect(plan.steps).toEqual([{ type: 'RELEASE_HOLD', intentId: 'pi_h', amount: 100_000 }]);
  expect(plan.balanceDue).toBe(0);
});

it('takes damage from the hold', () => {
  const plan = planSettlement({ chargesTotal: 55_000, netPaid: 25_000, holds: [{ intentId: 'pi_h', amount: 100_000 }], refundable: [] });
  expect(plan.steps).toEqual([{ type: 'CAPTURE_HOLD', intentId: 'pi_h', amount: 30_000 }]);
  expect([plan.owed, plan.balanceDue]).toEqual([30_000, 0]);
});

it('asks for what the hold cannot cover', () => {
  const plan = planSettlement({ chargesTotal: 200_000, netPaid: 25_000, holds: [{ intentId: 'pi_h', amount: 100_000 }], refundable: [] });
  expect(plan.steps).toEqual([{ type: 'CAPTURE_HOLD', intentId: 'pi_h', amount: 100_000 }]);
  expect(plan.balanceDue).toBe(75_000);
});

it('refunds an overpayment from the largest charge first', () => {
  const plan = planSettlement({
    chargesTotal: 20_000,
    netPaid: 30_000,
    holds: [],
    refundable: [
      { intentId: 'pi_a', refundable: 5_000 },
      { intentId: 'pi_b', refundable: 25_000 },
    ],
  });
  expect(plan.steps).toEqual([{ type: 'REFUND', intentId: 'pi_b', amount: 10_000 }]);
});

import type { Satang } from '../../shared/money';

export type HoldView = { intentId: string; amount: Satang };
export type RefundableView = { intentId: string; refundable: Satang };

export type SettlementInput = {
  /** The bill's charges_total. */
  chargesTotal: Satang;
  /** What the renter has paid so far, net of refunds. */
  netPaid: Satang;
  /** Deposit holds that can still be captured. */
  holds: readonly HoldView[];
  /** What each charge could still refund. */
  refundable: readonly RefundableView[];
};

export type SettlementStep =
  | { type: 'CAPTURE_HOLD'; intentId: string; amount: Satang }
  | { type: 'RELEASE_HOLD'; intentId: string; amount: Satang }
  | { type: 'REFUND'; intentId: string; amount: Satang };

export type SettlementPlan = {
  chargesTotal: Satang;
  netPaid: Satang;
  /** chargesTotal - netPaid: positive when the renter owes, negative when they paid too much. */
  owed: Satang;
  steps: SettlementStep[];
  /** What is still owed after the steps: the renter is asked to pay it. */
  balanceDue: Satang;
};

/**
 * What a settlement does with the money. What is owed is taken from the deposit holds first (in order); a hold that is
 * not needed, or the part of it not needed, is released; what the holds cannot cover is a balance due. An overpayment is
 * refunded, from the charge with the most refundable first.
 */
export function planSettlement(input: SettlementInput): SettlementPlan {
  const owed = input.chargesTotal - input.netPaid;
  const steps: SettlementStep[] = [];

  let toCollect = Math.max(0, owed);
  for (const hold of input.holds) {
    const take = Math.min(toCollect, hold.amount);
    if (take > 0) {
      // A partial capture releases the rest of the hold at the provider.
      steps.push({ type: 'CAPTURE_HOLD', intentId: hold.intentId, amount: take });
      toCollect -= take;
    } else {
      steps.push({ type: 'RELEASE_HOLD', intentId: hold.intentId, amount: hold.amount });
    }
  }

  let toRefund = Math.max(0, -owed);
  for (const charge of [...input.refundable].sort((a, b) => b.refundable - a.refundable)) {
    const give = Math.min(toRefund, charge.refundable);
    if (give <= 0) continue;
    steps.push({ type: 'REFUND', intentId: charge.intentId, amount: give });
    toRefund -= give;
  }

  return { chargesTotal: input.chargesTotal, netPaid: input.netPaid, owed, steps, balanceDue: toCollect };
}

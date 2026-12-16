import type { Satang } from '../../shared/money';

/** The platform fee on an amount the renter pays or the lender captures, rounded down. */
export const platformFee = (amount: Satang, bps: number): Satang => Math.floor((amount * bps) / 10_000);

/** The share of `fee` that belongs to `part` of `whole`, rounded down. */
export function proportionalFee(fee: Satang, whole: Satang, part: Satang): Satang {
  if (whole <= 0 || part <= 0) return 0;
  return Math.floor((fee * Math.min(part, whole)) / whole);
}

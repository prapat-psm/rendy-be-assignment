import type { Satang } from '../../shared/money';
import type { Bill, BillEntry, BillEntryKind } from './types';

/** Which entries a lender may add by hand, and the sign they must have. */
export const LENDER_ENTRY_RULES: Partial<Record<BillEntryKind, (amount: Satang) => boolean>> = {
  DAMAGE: (amount) => amount > 0,
  ADJUSTMENT: (amount) => amount !== 0,
};

export function computeBill(bookingId: string, entries: BillEntry[]): Bill {
  const byKind: Record<BillEntryKind, Satang> = { RENT: 0, SHIPPING: 0, DAMAGE: 0, ADJUSTMENT: 0 };
  for (const e of entries) byKind[e.kind] += e.amount;
  const chargesTotal = entries.reduce((s, e) => s + e.amount, 0);
  return { bookingId, entries, chargesTotal, byKind };
}

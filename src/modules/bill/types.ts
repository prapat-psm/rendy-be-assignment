import type { Satang } from '../../shared/money';

export type BillEntryKind = 'RENT' | 'SHIPPING' | 'DAMAGE' | 'ADJUSTMENT';

export type BillEntry = {
  id: number;
  bookingId: string;
  kind: BillEntryKind;
  /** Positive charges the renter; an ADJUSTMENT may be negative (a discount). */
  amount: Satang;
  note: string | null;
  createdBy: string;
  createdAt: Date;
};

export type Bill = {
  bookingId: string;
  entries: BillEntry[];
  /** What the renter is charged in total: the sum of every entry. Never negative. */
  chargesTotal: Satang;
  /** chargesTotal by kind, for the receipt. */
  byKind: Record<BillEntryKind, Satang>;
};

import type { Satang } from '../../shared/money';

export type ActorRole = 'RENTER' | 'LENDER' | 'SYSTEM';

export const ACTIVITY_TYPES = ['request', 'accept', 'decline', 'cancel', 'handover', 'return_confirmed', 'settle', 'note'] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

export type BookingPhase = 'requested' | 'accepted' | 'in_rental' | 'returned' | 'settled' | 'declined' | 'cancelled';

export type Booking = {
  id: string;
  listingId: string;
  renterId: string;
  lenderId: string;
  startDate: string;
  endDate: string;
  depositAmount: Satang;
  /** OPEN until booking hears from payment that the settlement is done. */
  settlementStatus: 'OPEN' | 'SETTLED';
  settlementId: string | null;
  settledAt: Date | null;
  createdAt: Date;
};

export type BookingActivity = {
  id: number;
  bookingId: string;
  type: ActivityType;
  actorId: string;
  actorRole: ActorRole;
  note: string | null;
  createdAt: Date;
};

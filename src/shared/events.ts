import type { Satang } from './money';

/** Every topic on the bus, with its payload. A topic and its payload are a contract between modules. */
export const Topic = {
  LateRentPayment: 'payment.late_rent_on_cancelled_booking',
  BookingRequested: 'booking.requested',
  BookingAccepted: 'booking.accepted',
  BookingDeclined: 'booking.declined',
  BookingCancelled: 'booking.cancelled',
  BookingHandedOver: 'booking.handed_over',
  BookingReturned: 'booking.returned',
  BookingSettled: 'booking.settled',
  BillEntryAdded: 'bill.entry_added',
  PaymentBookingSettled: 'payment.booking.settled',
} as const;

export type TopicName = (typeof Topic)[keyof typeof Topic];

export type BookingEventPayload = {
  bookingId: string;
  renterId: string;
  lenderId: string;
  actorId: string;
  activityId: number;
  occurredAt: string;
};

export type BillEntryAddedPayload = {
  bookingId: string;
  entryId: number;
  kind: string;
  amount: Satang;
  chargesTotal: Satang;
  occurredAt: string;
};

export type PaymentBookingSettledPayload = {
  bookingId: string;
  settlementId: string;
  /** What the renter owed when the settlement started (bill minus net paid). */
  owed: Satang;
  balanceDue: Satang;
  occurredAt: string;
};

export type BookingSettledPayload = {
  bookingId: string;
  settlementId: string;
  balanceDue: Satang;
  occurredAt: string;
};

export type LateRentPaymentPayload = { bookingId: string; intentId: string };

export type PayloadOf<T extends TopicName> = T extends typeof Topic.LateRentPayment
  ? LateRentPaymentPayload
  : T extends typeof Topic.PaymentBookingSettled
  ? PaymentBookingSettledPayload
  : T extends typeof Topic.BookingSettled
    ? BookingSettledPayload
    : T extends typeof Topic.BillEntryAdded
      ? BillEntryAddedPayload
      : BookingEventPayload;

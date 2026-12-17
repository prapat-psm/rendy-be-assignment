import type { Subscription } from '../infra/outbox/bus';
import { Topic } from '../shared/events';
import type { Deps } from './deps';
import { notify } from '../modules/notification/service';
import { onBillEntryAdded } from '../modules/payment/settlement.service';
import { onPaymentSettled } from '../modules/booking/settlement-reaction';
import { refundLateRent, releaseHoldsOnCancel } from '../modules/payment/cancellation';

/**
 * Who reacts to what. A consumer added here gets every message of its topic at least once (see infra/outbox/bus.ts).
 */
export const SUBSCRIPTIONS: readonly Subscription<Deps>[] = [
  { name: 'payment.refund-late-rent', topic: Topic.LateRentPayment, handle: refundLateRent },
  { name: 'payment.release-holds-on-cancel', topic: Topic.BookingCancelled, handle: releaseHoldsOnCancel },

  // A bill lowered after its settlement: payment refunds the difference (BE-5).
  { name: 'payment.square-up-on-bill-change', topic: Topic.BillEntryAdded, handle: onBillEntryAdded },

  { name: 'notification.booking-accepted', topic: Topic.BookingAccepted, handle: notify },
  { name: 'notification.booking-declined', topic: Topic.BookingDeclined, handle: notify },
  { name: 'notification.booking-cancelled', topic: Topic.BookingCancelled, handle: notify },
  { name: 'notification.booking-settled', topic: Topic.BookingSettled, handle: notify },
  { name: 'notification.bill-entry-added', topic: Topic.BillEntryAdded, handle: notify },

  { name: 'booking.settlement-reaction', topic: Topic.PaymentBookingSettled, handle: onPaymentSettled },
];

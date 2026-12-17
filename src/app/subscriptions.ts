import type { Subscription } from '../infra/outbox/bus';
import { Topic } from '../shared/events';
import type { Deps } from './deps';
import { notify } from '../modules/notification/service';
import { refundLateRent, releaseHoldsOnCancel } from '../modules/payment/cancellation';
import { onPaymentSettled } from '../modules/booking/settlement-reaction';

/**
 * Who reacts to what. A consumer added here gets every message of its topic at least once (see infra/outbox/bus.ts).
 */
export const SUBSCRIPTIONS: readonly Subscription<Deps>[] = [
  { name: 'payment.refund-late-rent', topic: Topic.LateRentPayment, handle: refundLateRent },
  { name: 'payment.release-holds-on-cancel', topic: Topic.BookingCancelled, handle: releaseHoldsOnCancel },

  { name: 'notification.booking-accepted', topic: Topic.BookingAccepted, handle: notify },
  { name: 'notification.booking-declined', topic: Topic.BookingDeclined, handle: notify },
  { name: 'notification.booking-cancelled', topic: Topic.BookingCancelled, handle: notify },
  { name: 'notification.booking-settled', topic: Topic.BookingSettled, handle: notify },
  { name: 'notification.bill-entry-added', topic: Topic.BillEntryAdded, handle: notify },

  { name: 'booking.settlement-reaction', topic: Topic.PaymentBookingSettled, handle: onPaymentSettled },
];

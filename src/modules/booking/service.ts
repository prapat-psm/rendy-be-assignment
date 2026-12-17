import type { Deps } from '../../app/deps';
import { withTransaction, type PoolClient } from '../../infra/db/pool';
import { enqueue } from '../../infra/outbox/outbox';
import { badRequest, conflict, forbidden, notFound } from '../../shared/errors';
import { newId } from '../../shared/ids';
import { insertEntry } from '../bill/repository';
import { findListing } from '../listing/repository';
import { ACTIVITY_RULES, ENDED_PHASES, availableActions, bookingPhase, fitsPhase } from './lifecycle';
import * as repo from './repository';
import { ACTIVITY_TYPES, type ActivityType, type ActorRole, type Booking, type BookingActivity, type BookingPhase } from './types';

export type Ctx = { userId: string };

const DAY_MS = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function rentalDays(startDate: string, endDate: string): number {
  return Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / DAY_MS) + 1;
}

export function roleOf(booking: Pick<Booking, 'renterId' | 'lenderId'>, userId: string): ActorRole | null {
  if (userId === booking.renterId) return 'RENTER';
  if (userId === booking.lenderId) return 'LENDER';
  return null;
}

export async function requestBooking(deps: Deps, ctx: Ctx, input: { listingId: string; startDate: string; endDate: string }) {
  if (!ISO_DATE.test(input.startDate) || !ISO_DATE.test(input.endDate)) badRequest('Dates must be YYYY-MM-DD');
  const days = rentalDays(input.startDate, input.endDate);
  if (!(days >= 1 && days <= 60)) badRequest('A rental is 1 to 60 days');
  const listing = await findListing(deps.pool, input.listingId);
  if (!listing || !listing.active) return notFound('Listing not found');
  if (listing.lenderId === ctx.userId) forbidden('You cannot rent your own listing');
  if ((await repo.overlappingBookings(deps.pool, listing.id, input.startDate, input.endDate)).length > 0) {
    conflict('Those dates are already booked');
  }

  const at = deps.clock.now();
  const booking = {
    id: newId('bk'),
    listingId: listing.id,
    renterId: ctx.userId,
    lenderId: listing.lenderId,
    startDate: input.startDate,
    endDate: input.endDate,
    depositAmount: listing.deposit,
    createdAt: at,
  };
  await withTransaction(deps.pool, async (tx) => {
    await repo.insertBooking(tx, booking);
    const activity = await repo.insertActivity(tx, { bookingId: booking.id, type: 'request', actorId: ctx.userId, actorRole: 'SYSTEM', at });
    await insertEntry(tx, { bookingId: booking.id, kind: 'RENT', amount: listing.pricePerDay * days, note: `${days} day(s)`, createdBy: 'system', at });
    if (listing.shippingFee > 0) {
      await insertEntry(tx, { bookingId: booking.id, kind: 'SHIPPING', amount: listing.shippingFee, note: null, createdBy: 'system', at });
    }
    await enqueue(tx, {
      topic: 'booking.requested',
      key: booking.id,
      payload: { bookingId: booking.id, renterId: booking.renterId, lenderId: booking.lenderId, actorId: ctx.userId, activityId: activity.id, occurredAt: at.toISOString() },
      at,
    });
  });
  return { bookingId: booking.id };
}

/**
 * Logs what a renter or lender did on a booking: accept, decline, cancel, handover, return_confirmed, or a note.
 * The app only offers the actions `availableActions` returns for the booking's phase.
 */
export async function logActivity(deps: Deps, ctx: Ctx, input: { bookingId: string; type: string; note?: string }): Promise<BookingActivity> {
  if (!(ACTIVITY_TYPES as readonly string[]).includes(input.type)) badRequest(`Unknown activity ${input.type}`);
  const type = input.type as ActivityType;
  const booking = await repo.findBooking(deps.pool, input.bookingId);
  if (!booking) return notFound('Booking not found');
  const role = roleOf(booking, ctx.userId);
  if (!role) return forbidden('Not your booking');

  const rule = ACTIVITY_RULES[type];
  if (!rule.actors.includes(role)) forbidden(`A ${role.toLowerCase()} cannot ${type} a booking`);

  return withTransaction(deps.pool, async (tx) => {
    // Decide on the booking as it is now: lock it, then read its history. Two changes to one booking take turns here,
    // and the second sees what the first wrote.
    await repo.lockBooking(tx, booking.id);
    const phase = bookingPhase((await repo.listActivities(tx, booking.id)).map((a) => a.type));
    if (!fitsPhase(rule, phase)) {
      if (ENDED_PHASES.includes(phase)) conflict(`This booking has already ended (${phase})`);
      conflict(`This booking is now ${phase.replaceAll('_', ' ')}. You cannot ${type.replaceAll('_', ' ')} it`);
    }
    if (type === 'cancel' && role === 'RENTER') {
      // Once the rent is paid only the lender may cancel (they refund the renter). Read under the lock: payment records
      // money holding the booking FOR SHARE, so a payment landing right now is either committed and seen here, or
      // waits until this cancel is committed.
      if ((await repo.paidAmount(tx, booking.id)) > 0) forbidden('This booking is paid; ask the lender to cancel it');
    }

    const at = deps.clock.now();
    const activity = await repo.insertActivity(tx, { bookingId: booking.id, type, actorId: ctx.userId, actorRole: role, note: input.note ?? null, at });
    if (rule.topic) {
      await enqueue(tx, {
        topic: rule.topic,
        key: booking.id,
        payload: { bookingId: booking.id, renterId: booking.renterId, lenderId: booking.lenderId, actorId: ctx.userId, activityId: activity.id, occurredAt: at.toISOString() },
        at,
      });
    }
    return activity;
  });
}

export type BookingView = Booking & { phase: BookingPhase; activities: BookingActivity[]; availableActions: ActivityType[] };

export async function getBooking(deps: Deps, ctx: Ctx, input: { bookingId: string }): Promise<BookingView> {
  const booking = await repo.findBooking(deps.pool, input.bookingId);
  if (!booking) return notFound('Booking not found');
  const role = roleOf(booking, ctx.userId);
  if (!role) return forbidden('Not your booking');
  const activities = await repo.listActivities(deps.pool, booking.id);
  const phase = bookingPhase(activities.map((a) => a.type));
  return { ...booking, phase, activities, availableActions: availableActions(phase, role) };
}

/** The booking and its phase, for other modules (payment, bill) that check where a booking is. */
export async function bookingWithPhase(db: Deps['pool'], bookingId: string): Promise<(Booking & { phase: BookingPhase }) | null> {
  const booking = await repo.findBooking(db, bookingId);
  if (!booking) return null;
  const activities = await repo.listActivities(db, bookingId);
  return { ...booking, phase: bookingPhase(activities.map((a) => a.type)) };
}

/** Read the phase after acquiring the same lock used for booking changes. */
export async function lockBookingAndPhase(tx: PoolClient, bookingId: string): Promise<BookingPhase> {
  if (!(await repo.lockBooking(tx, bookingId))) return notFound('Booking not found');
  const activities = await repo.listActivities(tx, bookingId);
  return bookingPhase(activities.map((activity) => activity.type));
}

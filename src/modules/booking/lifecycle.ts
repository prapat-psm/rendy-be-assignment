import { Topic, type TopicName } from '../../shared/events';
import type { ActivityType, ActorRole, BookingPhase } from './types';

/**
 * The booking lifecycle. A booking has no status column; its phase is read from its activities, first match wins.
 *
 *   requested --accept--> accepted --handover--> in_rental --return_confirmed--> returned --settle--> settled
 *       |  \--decline--> declined        |
 *       \------cancel------+-------------/--> cancelled
 */
export function bookingPhase(types: Iterable<ActivityType | string>): BookingPhase {
  const seen = new Set(types);
  if (seen.has('settle')) return 'settled';
  if (seen.has('decline')) return 'declined';
  if (seen.has('cancel')) return 'cancelled';
  if (seen.has('return_confirmed')) return 'returned';
  if (seen.has('handover')) return 'in_rental';
  if (seen.has('accept')) return 'accepted';
  return 'requested';
}

export const ENDED_PHASES: readonly BookingPhase[] = ['settled', 'declined', 'cancelled'];

type ActivityRule = {
  /** Who may log it. */
  actors: readonly ActorRole[];
  /** The phases it moves a booking out of; 'any' for activities that do not move it. */
  from: readonly BookingPhase[] | 'any';
  /** What is announced on the bus when it is logged. */
  topic: TopicName | null;
};

export const ACTIVITY_RULES: Record<ActivityType, ActivityRule> = {
  request: { actors: ['SYSTEM'], from: [], topic: Topic.BookingRequested },
  accept: { actors: ['LENDER'], from: ['requested'], topic: Topic.BookingAccepted },
  decline: { actors: ['LENDER'], from: ['requested'], topic: Topic.BookingDeclined },
  cancel: { actors: ['RENTER', 'LENDER'], from: ['requested', 'accepted'], topic: Topic.BookingCancelled },
  handover: { actors: ['LENDER'], from: ['accepted'], topic: Topic.BookingHandedOver },
  return_confirmed: { actors: ['LENDER'], from: ['in_rental'], topic: Topic.BookingReturned },
  settle: { actors: ['SYSTEM'], from: ['returned'], topic: Topic.BookingSettled },
  note: { actors: ['RENTER', 'LENDER'], from: 'any', topic: null },
};

/** Whether an activity may be logged on a booking in this phase. */
export const fitsPhase = (rule: ActivityRule, phase: BookingPhase): boolean => rule.from === 'any' || rule.from.includes(phase);

/** The buttons the app shows: what this role may log now. */
export function availableActions(phase: BookingPhase, role: ActorRole): ActivityType[] {
  return (Object.keys(ACTIVITY_RULES) as ActivityType[]).filter((type) => {
    const rule = ACTIVITY_RULES[type];
    return rule.actors.includes(role) && fitsPhase(rule, phase);
  });
}

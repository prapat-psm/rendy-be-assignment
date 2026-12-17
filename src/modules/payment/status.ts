import type { IntentStatus } from '../../infra/provider/types';

/**
 * How far a PaymentIntent has got. `rank` grows as the payment progresses; a terminal status ends it for good.
 * The provider can send statuses that are not in this table.
 */
export const INTENT_STATUS: Record<IntentStatus, { rank: number; terminal: boolean; label: string }> = {
  requires_payment_method: { rank: 0, terminal: false, label: 'Waiting for payment' },
  requires_confirmation: { rank: 1, terminal: false, label: 'Waiting for payment' },
  requires_action: { rank: 2, terminal: false, label: 'Waiting for the renter' },
  processing: { rank: 3, terminal: false, label: 'Payment processing' },
  requires_capture: { rank: 4, terminal: false, label: 'Deposit held' },
  succeeded: { rank: 5, terminal: true, label: 'Paid' },
  canceled: { rank: 5, terminal: true, label: 'Cancelled' },
};

const known = (status: string): status is IntentStatus => Object.hasOwn(INTENT_STATUS, status);

export const isTerminal = (status: string): boolean => known(status) && INTENT_STATUS[status].terminal;
export const statusLabel = (status: string): string => (known(status) ? INTENT_STATUS[status].label : 'Payment pending');
export const statusRank = (status: string): number => (known(status) ? INTENT_STATUS[status].rank : -1);

/**
 * Webhooks arrive late, twice, and out of order. The status projection only moves forward: an event older than the
 * one already applied is ignored, and a terminal status is never overwritten.
 *
 * Event times are whole seconds, and the provider sends `created`, `processing` and `requires_capture` (or `succeeded`)
 * of one checkout within the same second. Events of the same second cannot be ordered by time, so the one further along
 * (higher rank) wins; a same-second event that would move the status backwards is ignored. A status we read from the
 * provider ourselves (`provider_read`) is the provider's answer now, so it wins a same-second tie in either direction.
 */
export function shouldApplyStatus(input: {
  currentStatus: string | null;
  /** Provider time (whole seconds) of the event the current status came from. */
  currentAt: number | null;
  incomingStatus: string;
  incomingAt: number;
  /** Where the incoming status comes from. Default `webhook`. */
  source?: 'webhook' | 'provider_read';
}): boolean {
  if (input.currentStatus === input.incomingStatus) return false;
  if (input.currentStatus && isTerminal(input.currentStatus)) return false;
  if (input.currentAt != null && input.incomingAt < input.currentAt) return false;
  const sameSecond = input.currentAt != null && input.incomingAt === input.currentAt;
  if (sameSecond && input.source !== 'provider_read') return statusRank(input.incomingStatus) > statusRank(input.currentStatus ?? '');
  return true;
}

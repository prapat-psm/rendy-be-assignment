import type { Deps } from '../app/deps';
import * as booking from '../modules/booking/service';
import type { Ctx } from './context';

export const requestBooking = (deps: Deps, ctx: Ctx, input: { listingId: string; startDate: string; endDate: string }) =>
  booking.requestBooking(deps, ctx, input);

/** accept, decline, cancel, handover, return_confirmed, note. */
export const logActivity = (deps: Deps, ctx: Ctx, input: { bookingId: string; type: string; note?: string }) => booking.logActivity(deps, ctx, input);

export const getBooking = (deps: Deps, ctx: Ctx, input: { bookingId: string }) => booking.getBooking(deps, ctx, input);

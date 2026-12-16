/**
 * Ready-made situations for tests and local experiments: a test database, a booking at a given point of its life, and
 * the webhook and worker loops the deployed app runs on its own. Everything here goes through the public api layer.
 */
import { randomUUID } from 'node:crypto';
import { makeDeps, type Deps } from '../app/deps';
import { runScheduledJobs, runWorkers } from '../app/workers';
import { addBillEntry } from '../api/bill';
import { logActivity, requestBooking } from '../api/bookings';
import { createListing } from '../api/listings';
import { startPayment } from '../api/payments';
import { handleProviderWebhook } from '../api/webhooks';
import { createTestDb } from '../infra/db/test-db';
import type { ProviderEvent } from '../infra/provider/types';
import { FakeClock } from '../shared/clock';

export { runScheduledJobs, runWorkers };

export const renter = { userId: 'u_renter' };
export const lender = { userId: 'u_lender' };
export const stranger = { userId: 'u_stranger' };

export type TestDeps = Deps & { clock: FakeClock };

/** A fresh schema with every migration applied, and the app wired to it. Call `close()` in afterAll. */
export async function createTestEnv(): Promise<{ deps: TestDeps; close(): Promise<void> }> {
  const db = await createTestDb();
  const deps = makeDeps({ pool: db.pool, clock: new FakeClock() }) as TestDeps;
  return { deps, close: () => db.drop() };
}

/**
 * Delivers the webhooks the provider has sent since the last call, through the webhook endpoint. `reverse` delivers
 * them newest first, as can happen in production. An event answered with 500 is not retried here.
 */
export async function deliverWebhooks(
  deps: Deps,
  opts: { order?: 'sent' | 'reverse'; only?: (e: ProviderEvent) => boolean } = {},
): Promise<{ event: ProviderEvent; status: number }[]> {
  const events = deps.provider.takeEvents().filter(opts.only ?? (() => true));
  if (opts.order === 'reverse') events.reverse();
  const out: { event: ProviderEvent; status: number }[] = [];
  for (const event of events) out.push({ event, status: (await handleProviderWebhook(deps, event)).status });
  return out;
}

export type RentalTerms = { pricePerDay: number; days?: number; shippingFee?: number; deposit?: number };

export async function requestedBooking(deps: Deps, terms: RentalTerms): Promise<{ bookingId: string; listingId: string }> {
  const listing = await createListing(deps, lender, {
    title: 'Camping tent for four',
    description: 'Waterproof, with ground sheet',
    category: 'outdoor',
    pricePerDay: terms.pricePerDay,
    shippingFee: terms.shippingFee ?? 0,
    deposit: terms.deposit ?? 0,
  });
  const days = terms.days ?? 1;
  const end = new Date(Date.UTC(2026, 3, 1 + days - 1)).toISOString().slice(0, 10);
  const { bookingId } = await requestBooking(deps, renter, { listingId: listing.id, startDate: '2026-04-01', endDate: end });
  return { bookingId, listingId: listing.id };
}

export async function acceptedBooking(deps: Deps, terms: RentalTerms) {
  const booking = await requestedBooking(deps, terms);
  await logActivity(deps, lender, { bookingId: booking.bookingId, type: 'accept' });
  return booking;
}

/** The renter pays what the bill asks (rent and shipping) and the webhooks are delivered. */
export async function payRent(deps: Deps, bookingId: string): Promise<{ chargeId: string; intentId: string }> {
  const started = await startPayment(deps, renter, { bookingId, purpose: 'RENT', requestId: randomUUID() });
  await deps.provider.completeCheckout(started.intentId);
  await deliverWebhooks(deps);
  return { chargeId: started.chargeId, intentId: started.intentId };
}

/** The renter's card is authorised for the deposit (a manual-capture hold); webhooks delivered unless `deliver: false`. */
export async function holdDeposit(deps: Deps, bookingId: string, opts: { deliver?: boolean } = {}): Promise<{ chargeId: string; intentId: string }> {
  const started = await startPayment(deps, renter, { bookingId, purpose: 'DEPOSIT', requestId: randomUUID() });
  await deps.provider.completeCheckout(started.intentId);
  if (opts.deliver !== false) await deliverWebhooks(deps);
  return { chargeId: started.chargeId, intentId: started.intentId };
}

/** Paid, deposit held (if any), handed over and returned: ready for the lender to add charges and settle. */
export async function returnedBooking(deps: Deps, terms: RentalTerms) {
  const { bookingId, listingId } = await acceptedBooking(deps, terms);
  const rent = await payRent(deps, bookingId);
  const deposit = (terms.deposit ?? 0) > 0 ? await holdDeposit(deps, bookingId) : null;
  await logActivity(deps, lender, { bookingId, type: 'handover' });
  await logActivity(deps, lender, { bookingId, type: 'return_confirmed' });
  await runWorkers(deps);
  return { bookingId, listingId, rent, deposit };
}

/** The lender charges for damage found on return. */
export const chargeDamage = (deps: Deps, bookingId: string, amount: number) => addBillEntry(deps, lender, { bookingId, kind: 'DAMAGE', amount, note: 'damage found on return' });

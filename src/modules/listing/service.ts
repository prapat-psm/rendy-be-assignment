import type { Deps } from '../../app/deps';
import { badRequest } from '../../shared/errors';
import { newId } from '../../shared/ids';
import { assertSatang } from '../../shared/money';
import type { Ctx } from '../booking/service';
import { insertListing, type Listing } from './repository';

export async function createListing(
  deps: Deps,
  ctx: Ctx,
  input: { title: string; description?: string; category: string; pricePerDay: number; shippingFee?: number; deposit?: number },
): Promise<Listing> {
  const title = input.title.trim();
  if (title.length < 3 || title.length > 120) badRequest('Title must be 3 to 120 characters');
  for (const [k, v] of Object.entries({ pricePerDay: input.pricePerDay, shippingFee: input.shippingFee ?? 0, deposit: input.deposit ?? 0 })) {
    assertSatang(v, k);
    if (v < 0) badRequest(`${k} cannot be negative`);
  }
  const listing: Listing = {
    id: newId('ls'),
    lenderId: ctx.userId,
    title,
    description: input.description?.trim() ?? '',
    category: input.category,
    pricePerDay: input.pricePerDay,
    shippingFee: input.shippingFee ?? 0,
    deposit: input.deposit ?? 0,
    active: true,
    createdAt: deps.clock.now(),
  };
  await insertListing(deps.pool, listing);
  return listing;
}

import type { Deps } from '../app/deps';
import { searchListings as search, type ListingQuery } from '../modules/listing/search';
import { createListing as create } from '../modules/listing/service';
import type { Ctx } from './context';

export const createListing = (deps: Deps, ctx: Ctx, input: Parameters<typeof create>[2]) => create(deps, ctx, input);

export const searchListings = (deps: Deps, _ctx: Ctx, query: ListingQuery) => search(deps.pool, query);

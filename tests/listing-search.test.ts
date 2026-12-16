import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createListing, searchListings } from '../src/api/listings';
import { buildSearch } from '../src/modules/listing/search';
import { createTestEnv, lender, renter, type TestDeps } from '../src/dev/scenario';

let deps: TestDeps;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ deps, close } = await createTestEnv());
  const items = [
    { title: 'Sony A7 III camera body', description: 'Full frame, two batteries', category: 'camera', pricePerDay: 90_000 },
    { title: 'Camping tent', description: 'Fits 4 people, 100% waterproof', category: 'outdoor', pricePerDay: 25_000 },
    { title: 'Folding camp chair', description: 'Light', category: 'outdoor', pricePerDay: 5_000 },
  ];
  for (const item of items) {
    await createListing(deps, lender, item);
    deps.clock.tick(1000);
  }
});
afterAll(() => close());

describe('searchListings', () => {
  it('matches every keyword in the title or description', async () => {
    const found = await searchListings(deps, renter, { keyword: 'camp waterproof' });
    expect(found.map((l) => l.title)).toEqual(['Camping tent']);
  });

  it('filters by category and price, newest first', async () => {
    const found = await searchListings(deps, renter, { category: 'outdoor', maxPricePerDay: 30_000 });
    expect(found.map((l) => l.title)).toEqual(['Folding camp chair', 'Camping tent']);
  });

  it('treats % as a character, not a wildcard', async () => {
    expect((await searchListings(deps, renter, { keyword: '100%' })).map((l) => l.title)).toEqual(['Camping tent']);
    expect(await searchListings(deps, renter, { keyword: '%' })).toHaveLength(1);
  });
});

it('caps the page size', () => {
  const { params } = buildSearch({ limit: 5000 });
  expect(params.at(-1)).toBe(100);
});

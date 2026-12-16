import type { Deps } from '../app/deps';
import * as bill from '../modules/bill/service';
import type { BillEntryKind } from '../modules/bill/types';
import type { Ctx } from './context';

export const addBillEntry = (deps: Deps, ctx: Ctx, input: { bookingId: string; kind: BillEntryKind; amount: number; note?: string }) =>
  bill.addBillEntry(deps, ctx, input);

export const getBill = (deps: Deps, ctx: Ctx, input: { bookingId: string }) => bill.getBill(deps, ctx, input);

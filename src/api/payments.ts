import type { Deps } from '../app/deps';
import type { ChargePurpose } from '../modules/payment/ledger.repository';
import * as payments from '../modules/payment/payments.service';
import * as settlement from '../modules/payment/settlement.service';
import { getPaymentSummary as summary } from '../modules/payment/summary';
import type { Ctx } from './context';

export const startPayment = (deps: Deps, ctx: Ctx, input: { bookingId: string; purpose: ChargePurpose; requestId: string }) =>
  payments.startPayment(deps, ctx, input);

export const refundRenter = (deps: Deps, ctx: Ctx, input: { bookingId: string; chargeId: string; amount: number; requestId: string }) =>
  payments.refundRenter(deps, ctx, input);

export const settleBooking = (deps: Deps, ctx: Ctx, input: { bookingId: string }) => settlement.settleBooking(deps, ctx, input);

export const getPaymentSummary = (deps: Deps, ctx: Ctx, input: { bookingId: string }) => summary(deps, ctx, input);

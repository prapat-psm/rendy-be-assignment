import crypto from 'node:crypto';
import { registerWebhookRoutes } from '../webhook-router';
import { env } from './legacy/env';
import { store, TransactionStatus, TransactionType } from './legacy/db';
import { logged } from './legacy/logger';

type Handler = (request: unknown, reply: unknown) => Promise<unknown>;

let handler: Handler | undefined;
await registerWebhookRoutes({
  post: (path: string, h: Handler) => {
    if (path === '/webhooks/payments') handler = h;
  },
} as never);

export function sign(raw: string, secret = env.WEBHOOK_SECRET ?? ''): string {
  return crypto.createHmac('sha256', secret).update(raw).digest('base64');
}

/** Posts one webhook to the old route and returns the HTTP status it answered. */
export async function post(event: object, opts: { signature?: string | null } = {}): Promise<number> {
  const raw = JSON.stringify(event);
  const signature = opts.signature === undefined ? sign(raw) : opts.signature;
  let status = 0;
  const reply = {
    status(code: number) {
      status = code;
      return { send: () => undefined };
    },
  };
  await handler!({ rawBody: raw, body: JSON.parse(raw), headers: signature === null ? {} : { 'x-provider-signature': signature } }, reply);
  return status;
}

export const LENDER = 'user_lender';
export const RENTER = 'user_renter';

/** A lender with a wallet and a connected payment account, and one pending payment of `amountBaht`. */
export function seed(amountBaht: number, providerTxId = 'pi_1') {
  store.reset();
  logged.length = 0;
  env.WEBHOOK_SECRET = 'whsec_test';
  env.PLATFORM_FEE_PERCENT = 10;
  const wallet = store.insert('wallet', {
    userId: LENDER,
    availableBalance: 0,
    pendingBalance: 0,
    totalEarnings: 0,
    withdrawnAmount: 0,
    frozenBalance: 0,
  });
  store.insert('paymentAccount', { userId: LENDER, providerAccountId: 'acct_lender' });
  const tx = store.insert('transaction', {
    type: TransactionType.PAYMENT,
    status: TransactionStatus.PENDING,
    bookingId: 'bk_1',
    amount: amountBaht,
    lenderId: LENDER,
    providerTxId,
  });
  return { wallet, tx };
}

export const payouts = () => store.rows('transaction').filter((t) => t.type === TransactionType.PAYOUT);
export const refunds = () => store.rows('transaction').filter((t) => t.type === TransactionType.REFUND);
export const wallet = () => store.rows('wallet').find((w) => w.userId === LENDER)!;
export const sum = (rows: { amount: number }[]) => rows.reduce((s, r) => s + Number(r.amount), 0);

/** Moves every payout row back in time, past the withholding window. */
export function ageAllRows(days: number) {
  const past = new Date(Date.now() - days * 86_400_000);
  for (const t of store.rows('transaction')) t.createdAt = past;
}

/** `amount` is what we asked for (the hold), `amountReceived` what was captured; they differ on a partial capture. */
export const piSucceeded = (id: string, amountReceived: number, amount: number = amountReceived) => ({
  id: `evt_${Math.random().toString(36).slice(2)}`,
  type: 'payment_intent.succeeded',
  data: { object: { object: 'payment_intent', id, amount, amount_received: amountReceived, status: 'succeeded' } },
});
export const chargeEvent = (type: string, pi: string, extra: object = {}) => ({
  id: `evt_${Math.random().toString(36).slice(2)}`,
  type,
  data: { object: { object: 'charge', id: `ch_${Math.random().toString(36).slice(2)}`, payment_intent: pi, ...extra } },
});
export const payoutEvent = (type: 'payout.paid' | 'payout.failed', id: string, amountSatang: number, account?: string) => ({
  id: `evt_${Math.random().toString(36).slice(2)}`,
  type,
  ...(account ? { account } : {}),
  data: { object: { object: 'payout', id, amount: amountSatang, arrival_date: 1767348130 } },
});

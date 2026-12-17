/**
 * Reproductions for the findings in REVIEW.md, run against the old `review/webhook-router.ts`.
 *
 * Each finding is one scenario that returns what it measured, checked twice by `bug(...)`:
 * - `today`: the wrong result the old code gives, asserted exactly. These are the numbers REVIEW.md quotes.
 * - `should`: the correct result, run with `it.fails`. It passes only while the bug is there. When someone fixes the
 *   bug, `today` and the `it.fails` both go red, which forces the fixer to delete `today` and drop `.fails`: the
 *   correct expectation is already written and is run on every run.
 * Written test-first: the `should` expectations were written and run before anything else (17 failures, the 2 sanity
 * tests passing); that run confirmed or corrected each finding.
 *
 * A green run therefore CONFIRMS THE BUGS. Test names carry "BUG today" / "BUG should" so the report says so.
 * `it.fails` would also pass if the scenario crashed, so the sanity block shows the harness works, and the `today`
 * twin of each scenario shows it ran to the end.
 *
 * Limits: the legacy db is an in-memory fake, not Postgres. It keeps Prisma's query semantics (undefined in a where
 * is ignored) and lets concurrent requests interleave at every await, enough to show the code has no transaction,
 * lock or unique key. It does not model real isolation levels or lock timing.
 *
 * Run: npm run test:review (no database). It is not part of `npm test`: run it when changing REVIEW.md or the harness.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { platformFeeBaht, WalletService } from '../webhook-router';
import { env } from './legacy/env';
import { store, TransactionStatus } from './legacy/db';
import { ageAllRows, chargeEvent, LENDER, payoutEvent, payouts, piSucceeded, post, refunds, seed, sum, wallet } from './harness';

/** One finding: the scenario runs fresh for each check. */
function bug<T>(title: string, scenario: () => Promise<T> | T, expected: { today: T; should: T }) {
  it(`BUG today: ${title}`, async () => {
    expect(await scenario()).toEqual(expected.today);
  });
  it.fails(`BUG should (fails until fixed): ${title}`, async () => {
    expect(await scenario()).toEqual(expected.should);
  });
}

const status = () => store.rows('transaction')[0]?.status;
const baht = (n: number) => Math.round(n * 100) / 100;

describe('harness sanity: the happy path works, so the reproductions below are not harness errors', () => {
  beforeEach(() => seed(2500));
  it('one signed payment_intent.succeeded credits the lender amount - 10% once', async () => {
    expect(await post(piSucceeded('pi_1', 250000))).toBe(200);
    expect(payouts().map((p) => p.amount)).toEqual([2250]);
    expect(status()).toBe(TransactionStatus.SUCCESS);
  });
  it('a bad signature is refused when the secret is set', async () => {
    expect(await post(piSucceeded('pi_1', 250000), { signature: 'nope' })).toBe(400);
    expect(payouts()).toHaveLength(0);
  });
});

describe('F1 signature check fails open', () => {
  bug(
    'with WEBHOOK_SECRET unset, an unsigned forged success is accepted and credits the lender',
    async () => {
      seed(2500);
      env.WEBHOOK_SECRET = undefined;
      const answered = await post(piSucceeded('pi_1', 250000), { signature: null });
      return { refused: answered !== 200, credited: sum(payouts()) };
    },
    { today: { refused: false, credited: 2250 }, should: { refused: true, credited: 0 } },
  );
  bug(
    'one captured, correctly signed charge.refunded replayed three times debits the lender three times',
    async () => {
      seed(100);
      await post(piSucceeded('pi_1', 10000));
      const captured = chargeEvent('charge.refunded', 'pi_1', { amount: 10000, amount_refunded: 5000 });
      for (let i = 0; i < 3; i++) await post(captured);
      return refunds().length;
    },
    { today: 3, should: 1 },
  );
  it('checked, not a bug: replaying a payment success after it is SUCCESS pays nothing (status guard, line 59)', async () => {
    seed(2500);
    const evt = piSucceeded('pi_1', 250000);
    await post(evt);
    await post(evt);
    expect(payouts()).toHaveLength(1);
  });
});

describe('F2 lender credited the stored amount, not the amount received', () => {
  bug(
    '฿300 captured from a ฿1,000 deposit',
    async () => {
      seed(1000, 'pi_dep');
      await post(piSucceeded('pi_dep', 30000, 100000)); // ฿1,000 hold, ฿300 captured
      return sum(payouts());
    },
    { today: 900, should: 270 },
  );
  bug(
    // Assumes the provider sends charge.succeeded on authorisation (Stripe does); see REVIEW.md finding 2.
    'charge.succeeded for an authorised, uncaptured hold (assumes Stripe-like events)',
    async () => {
      seed(1000, 'pi_dep');
      await post(chargeEvent('charge.succeeded', 'pi_dep', { amount: 100000, captured: false }));
      return sum(payouts());
    },
    { today: 900, should: 0 },
  );
});

describe('F3 check-then-act idempotency', () => {
  bug(
    'charge.succeeded and payment_intent.succeeded at the same moment',
    async () => {
      seed(2500);
      await Promise.all([post(chargeEvent('charge.succeeded', 'pi_1', { amount: 250000, captured: true })), post(piSucceeded('pi_1', 250000))]);
      return payouts().map((p) => p.amount);
    },
    { today: [2250, 2250], should: [2250] },
  );
});

describe('F4 every error answers 200', () => {
  bug(
    'a DB error creating the payout is acknowledged and the redelivery is skipped',
    async () => {
      seed(2500);
      const evt = piSucceeded('pi_1', 250000);
      store.failNext('transaction', 'create');
      const first = await post(evt);
      await post(evt);
      // status is left out: with the fix (one transaction) it rolls back to PENDING, which is fine either way
      return { firstAcknowledged: first === 200, payouts: payouts().map((p) => p.amount) };
    },
    {
      today: { firstAcknowledged: true, payouts: [] },
      should: { firstAcknowledged: false, payouts: [2250] },
    },
  );
  bug(
    'a webhook that arrives before our payment row is committed is acknowledged and dropped',
    async () => {
      seed(2500);
      store.rows('transaction').length = 0;
      return (await post(piSucceeded('pi_new', 250000))) === 200 ? 'acknowledged' : 'retried';
    },
    { today: 'acknowledged', should: 'retried' },
  );
});

describe('F5 charge.refunded records the cumulative amount', () => {
  bug(
    'refunds of ฿33.33, ฿33.33 and ฿33.35 on a ฿100.01 payment',
    async () => {
      seed(100.01);
      await post(piSucceeded('pi_1', 10001));
      for (const cumulative of [3333, 6666, 10001]) await post(chargeEvent('charge.refunded', 'pi_1', { amount: 10001, amount_refunded: cumulative }));
      return baht(sum(refunds())); // debit to the lender
    },
    { today: 200, should: 90.01 }, // should: each refund net of the fee the provider returns with it
  );
  bug(
    'a redelivered charge.refunded',
    async () => {
      seed(100);
      await post(piSucceeded('pi_1', 10000));
      const evt = chargeEvent('charge.refunded', 'pi_1', { amount: 10000, amount_refunded: 5000 });
      await post(evt);
      await post(evt);
      return refunds().length;
    },
    { today: 2, should: 1 },
  );
  it('checked, not a bug: charge.refunded before payment_intent.succeeded ends the same as the normal order', async () => {
    const run = async (refundFirst: boolean) => {
      seed(1000);
      const success = piSucceeded('pi_1', 100000);
      const refund = chargeEvent('charge.refunded', 'pi_1', { amount: 100000, amount_refunded: 30000 });
      for (const e of refundFirst ? [refund, success] : [success, refund]) await post(e);
      ageAllRows(30);
      await WalletService.recalculateWalletBalance(LENDER);
      return [sum(payouts()), sum(refunds()), wallet().totalEarnings, wallet().availableBalance];
    };
    expect(await run(true)).toEqual(await run(false));
    expect(await run(true)).toEqual([900, 300, 600, 600]);
  });
});

describe('F6 undefined in a Prisma where matches any row', () => {
  bug(
    'a platform payout.paid (no account field) of ฿500,000',
    async () => {
      seed(2500);
      await post(payoutEvent('payout.paid', 'po_platform', 50_000_000));
      return { lenderWithdrawn: wallet().withdrawnAmount };
    },
    { today: { lenderWithdrawn: 500_000 }, should: { lenderWithdrawn: 0 } },
  );
  bug(
    'a charge.succeeded without a payment_intent field, with an unrelated payment pending',
    async () => {
      seed(2500);
      const evt = chargeEvent('charge.succeeded', 'unused', { amount: 999, captured: true });
      delete (evt.data.object as Record<string, unknown>).payment_intent;
      await post(evt);
      return { unrelated: status(), credited: sum(payouts()) };
    },
    { today: { unrelated: 'SUCCESS', credited: 2250 }, should: { unrelated: 'PENDING', credited: 0 } },
  );
  bug(
    'a charge.refunded without a payment_intent field, with an unrelated paid booking',
    async () => {
      seed(2500);
      await post(piSucceeded('pi_1', 250000));
      const evt = chargeEvent('charge.refunded', 'unused', { amount: 50000, amount_refunded: 50000 });
      delete (evt.data.object as Record<string, unknown>).payment_intent;
      await post(evt);
      return refunds().map((r) => [r.metadata.lenderId, r.amount]);
    },
    { today: [[LENDER, 500]], should: [] },
  );
});

describe('F7 a decline is treated as final', () => {
  bug(
    'first card declined, second card succeeds',
    async () => {
      seed(2500);
      await post(chargeEvent('charge.failed', 'pi_1', { amount: 250000, failure_message: 'card_declined' }));
      await post(piSucceeded('pi_1', 250000));
      return { status: status(), credited: sum(payouts()) };
    },
    { today: { status: 'FAILED', credited: 0 }, should: { status: 'SUCCESS', credited: 2250 } },
  );
});

describe('F8 payout webhooks', () => {
  const payoutState = () => ({ statuses: store.rows('payoutRequest').map((p) => p.status), withdrawn: wallet().withdrawnAmount });
  bug(
    'payout.paid then payout.failed',
    async () => {
      seed(2500);
      await post(payoutEvent('payout.paid', 'po_1', 500000, 'acct_lender'));
      await post(payoutEvent('payout.failed', 'po_1', 500000, 'acct_lender'));
      return payoutState();
    },
    { today: { statuses: ['COMPLETED'], withdrawn: 5000 }, should: { statuses: ['FAILED'], withdrawn: 0 } },
  );
  bug(
    'payout.failed then payout.paid',
    async () => {
      seed(2500);
      await post(payoutEvent('payout.failed', 'po_1', 500000, 'acct_lender'));
      await post(payoutEvent('payout.paid', 'po_1', 500000, 'acct_lender'));
      return payoutState();
    },
    { today: { statuses: ['FAILED'], withdrawn: 0 }, should: { statuses: ['COMPLETED'], withdrawn: 5000 } },
  );
  bug(
    'two copies of payout.paid at once',
    async () => {
      seed(2500);
      const evt = payoutEvent('payout.paid', 'po_1', 500000, 'acct_lender');
      await Promise.all([post(evt), post(evt)]);
      return store.rows('payoutRequest').length;
    },
    { today: 2, should: 1 },
  );
});

describe('F9 float baht, fee rounded half up', () => {
  bug('fee on ฿100.05', () => platformFeeBaht(100.05), { today: 10.01, should: 10 });
  bug('fee on ฿20.05', () => platformFeeBaht(20.05), { today: 2.01, should: 2 });
  bug('fee on ฿33.35', () => platformFeeBaht(33.35), { today: 3.34, should: 3.33 });
});

describe('F10 wallet clamps hide debt', () => {
  bug(
    'earn ฿900, withdraw ฿900, refund ฿1,000',
    async () => {
      seed(1000);
      await post(piSucceeded('pi_1', 100000));
      ageAllRows(30);
      await WalletService.recalculateWalletBalance(LENDER);
      await post(payoutEvent('payout.paid', 'po_1', 90000, 'acct_lender'));
      await post(chargeEvent('charge.refunded', 'pi_1', { amount: 100000, amount_refunded: 100000 }));
      await WalletService.recalculateWalletBalance(LENDER);
      return { available: wallet().availableBalance, debtShown: wallet().availableBalance < 0 };
    },
    // should: negative (-฿900 if the fee comes back, -฿1,000 if not); only the sign is asserted
    { today: { available: 0, debtShown: false }, should: { available: expect.any(Number), debtShown: true } as never },
  );
});

/**
 * Reproductions for the findings in REVIEW.md, run against the old `review/webhook-router.ts`.
 *
 * Written test-first: each test was first written asserting the correct behaviour (the `should:` line) and run to
 * watch it fail with the wrong numbers the review claims. That run is what confirmed (or corrected) each finding.
 * The tests now pin the observed wrong behaviour, so they stay green and document exactly what the old code does.
 * When a finding is fixed, its test goes red: replace its assertions with the `should:` line.
 *
 * A green run here therefore CONFIRMS THE BUGS; it does not mean the code is correct. Every describe block that pins
 * a bug is named "BUG pinned: ..." so the report says so. The RED run (correct expectations, 17 failures) is kept in
 * review/tests/RED-run.txt.
 *
 * Limits: the legacy db is an in-memory fake, not Postgres. It reproduces Prisma's query semantics (undefined in a
 * where is ignored) and lets concurrent requests interleave at every await, which is enough to show that the code has
 * no transaction, lock or unique key. It does not model real isolation levels or lock timing.
 *
 * Run: npm run test:review   (no database needed)
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { platformFeeBaht, WalletService } from '../webhook-router';
import { env } from './legacy/env';
import { store, TransactionStatus } from './legacy/db';
import { ageAllRows, chargeEvent, LENDER, payoutEvent, payouts, piSucceeded, post, refunds, seed, sum, wallet } from './harness';

describe('harness sanity: the happy path works, so the reproductions below are not harness errors', () => {
  beforeEach(() => seed(2500));
  it('one signed payment_intent.succeeded credits the lender amount - 10% once', async () => {
    expect(await post(piSucceeded('pi_1', 250000))).toBe(200);
    expect(payouts().map((p) => p.amount)).toEqual([2250]);
    expect(store.rows('transaction')[0].status).toBe(TransactionStatus.SUCCESS);
  });
  it('a bad signature is refused when the secret is set', async () => {
    expect(await post(piSucceeded('pi_1', 250000), { signature: 'nope' })).toBe(400);
    expect(payouts()).toHaveLength(0);
  });
});

describe('BUG pinned: F1 signature check fails open', () => {
  beforeEach(() => seed(2500));
  it('with WEBHOOK_SECRET unset, an unsigned forged success credits the lender', async () => {
    // should: status is not 200 and no payout is created
    env.WEBHOOK_SECRET = undefined;
    expect(await post(piSucceeded('pi_1', 250000), { signature: null })).toBe(200);
    expect(sum(payouts())).toBe(2250);
  });
  it('a replayed genuine event is processed again once the row is back to PENDING (event id is never stored)', async () => {
    // should: one payout
    const evt = piSucceeded('pi_1', 250000);
    await post(evt);
    store.rows('transaction')[0].status = TransactionStatus.PENDING;
    await post(evt);
    expect(payouts()).toHaveLength(2);
  });
});

describe('BUG pinned: F2 lender credited the stored amount, not the amount received', () => {
  it('฿300 captured from a ฿1,000 deposit credits the lender ฿900', async () => {
    // should: ฿270 (฿300 - 10%)
    seed(1000, 'pi_dep');
    await post(piSucceeded('pi_dep', 30000));
    expect(sum(payouts())).toBe(900);
  });
  it('charge.succeeded for an authorised, uncaptured hold credits the full deposit', async () => {
    // should: nothing credited
    seed(1000, 'pi_dep');
    await post(chargeEvent('charge.succeeded', 'pi_dep', { amount: 100000, captured: false }));
    expect(sum(payouts())).toBe(900);
  });
});

describe('BUG pinned: F3 check-then-act idempotency', () => {
  beforeEach(() => seed(2500));
  it('charge.succeeded and payment_intent.succeeded at the same moment credit ฿2,250 twice', async () => {
    // should: ฿2,250 once
    await Promise.all([post(chargeEvent('charge.succeeded', 'pi_1', { amount: 250000, captured: true })), post(piSucceeded('pi_1', 250000))]);
    expect(payouts().map((p) => p.amount)).toEqual([2250, 2250]);
  });
});

describe('BUG pinned: F4 every error answers 200', () => {
  beforeEach(() => seed(2500));
  it('a DB error creating the payout is acknowledged, and the redelivery is skipped: the lender is never credited', async () => {
    // should: first answer is not 200, and the redelivery credits ฿2,250
    const evt = piSucceeded('pi_1', 250000);
    store.failNext('transaction', 'create');
    expect(await post(evt)).toBe(200);
    expect(store.rows('transaction')[0].status).toBe(TransactionStatus.SUCCESS);
    expect(await post(evt)).toBe(200);
    expect(payouts()).toHaveLength(0);
  });
  it('a webhook that arrives before our payment row is committed is acknowledged and dropped', async () => {
    // should: not 200, so the provider retries
    store.rows('transaction').length = 0;
    expect(await post(piSucceeded('pi_new', 250000))).toBe(200);
  });
});

describe('BUG pinned: F5 charge.refunded records the cumulative amount', () => {
  it('refunds of ฿33.33, ฿33.33 and ฿33.35 on a ฿100.01 payment debit the lender ฿200.00', async () => {
    // should: ฿90.01 in total (each refund net of the fee the provider returns with it)
    seed(100.01);
    await post(piSucceeded('pi_1', 10001));
    for (const cumulative of [3333, 6666, 10001]) await post(chargeEvent('charge.refunded', 'pi_1', { amount: 10001, amount_refunded: cumulative }));
    expect(refunds().map((r) => r.amount)).toEqual([33.33, 66.66, 100.01]);
    expect(Math.round(sum(refunds()) * 100) / 100).toBe(200);
  });
  it('a redelivered charge.refunded is recorded twice', async () => {
    // should: once
    seed(100);
    await post(piSucceeded('pi_1', 10000));
    const evt = chargeEvent('charge.refunded', 'pi_1', { amount: 10000, amount_refunded: 5000 });
    await post(evt);
    await post(evt);
    expect(refunds()).toHaveLength(2);
  });
});

describe('BUG pinned: F6 undefined in a Prisma where matches any row', () => {
  it("a platform payout (no account field) of ฿500,000 is booked as the lender's withdrawal", async () => {
    // should: no payoutRequest for the lender
    seed(2500);
    await post(payoutEvent('payout.paid', 'po_platform', 50_000_000));
    expect(store.rows('payoutRequest').map((p) => [p.userId, p.amount])).toEqual([[LENDER, 500_000]]);
    expect(wallet().withdrawnAmount).toBe(500_000);
  });
  it('a charge event without a payment_intent field marks an unrelated payment paid and credits its lender', async () => {
    // should: the unrelated payment stays PENDING
    seed(2500);
    const evt = chargeEvent('charge.succeeded', 'unused', { amount: 999, captured: true });
    delete (evt.data.object as Record<string, unknown>).payment_intent;
    await post(evt);
    expect(store.rows('transaction')[0].status).toBe(TransactionStatus.SUCCESS);
    expect(sum(payouts())).toBe(2250);
  });
});

describe('BUG pinned: F7 a decline is treated as final', () => {
  it('first card declined, second card succeeds: payment stays FAILED and the lender is never credited', async () => {
    // should: SUCCESS and ฿2,250 credited
    seed(2500);
    await post(chargeEvent('charge.failed', 'pi_1', { amount: 250000, failure_message: 'card_declined' }));
    await post(piSucceeded('pi_1', 250000));
    expect(store.rows('transaction')[0].status).toBe(TransactionStatus.FAILED);
    expect(payouts()).toHaveLength(0);
  });
});

describe('BUG pinned: F8 payout webhooks', () => {
  it('payout.paid then payout.failed: the failure is ignored and ฿5,000 stays withdrawn', async () => {
    // should: status FAILED, withdrawn ฿0
    seed(2500);
    await post(payoutEvent('payout.paid', 'po_1', 500000, 'acct_lender'));
    await post(payoutEvent('payout.failed', 'po_1', 500000, 'acct_lender'));
    expect(store.rows('payoutRequest').map((p) => p.status)).toEqual(['COMPLETED']);
    expect(wallet().withdrawnAmount).toBe(5000);
  });
  it('two copies of payout.paid at once record the ฿5,000 withdrawal twice', async () => {
    // should: one row, withdrawn ฿5,000
    seed(2500);
    const evt = payoutEvent('payout.paid', 'po_1', 500000, 'acct_lender');
    await Promise.all([post(evt), post(evt)]);
    expect(store.rows('payoutRequest')).toHaveLength(2);
  });
});

describe('BUG pinned: F9 float baht, fee rounded half up', () => {
  it('fee on ฿100.05 is ฿10.01', () => {
    // should: ฿10.00 (10% rounded down)
    expect(platformFeeBaht(100.05)).toBe(10.01);
  });
  it('fee on ฿20.05 is ฿2.01', () => {
    // should: ฿2.00
    expect(platformFeeBaht(20.05)).toBe(2.01);
  });
  it('fee on ฿33.35 is ฿3.34', () => {
    // should: ฿3.33
    expect(platformFeeBaht(33.35)).toBe(3.34);
  });
});

describe('BUG pinned: F10 wallet clamps hide debt', () => {
  it('earn ฿900, withdraw ฿900, refund ฿1,000: wallet shows ฿0 available and ฿0 earnings', async () => {
    // should: a negative balance the next earnings must cover
    seed(1000);
    await post(piSucceeded('pi_1', 100000));
    ageAllRows(30);
    await WalletService.recalculateWalletBalance(LENDER);
    await post(payoutEvent('payout.paid', 'po_1', 90000, 'acct_lender'));
    await post(chargeEvent('charge.refunded', 'pi_1', { amount: 100000, amount_refunded: 100000 }));
    await WalletService.recalculateWalletBalance(LENDER);
    expect(wallet().availableBalance).toBe(0);
    expect(wallet().totalEarnings).toBe(0);
  });
});

describe('BUG pinned: F8 payout.failed before payout.paid (from review)', () => {
  it('payout.failed then payout.paid: the payout stays FAILED and the ฿5,000 that left is never counted as withdrawn', async () => {
    // should: status COMPLETED, withdrawn ฿5,000
    seed(2500);
    await post(payoutEvent('payout.failed', 'po_1', 500000, 'acct_lender'));
    await post(payoutEvent('payout.paid', 'po_1', 500000, 'acct_lender'));
    expect(store.rows('payoutRequest').map((p) => p.status)).toEqual(['FAILED']);
    expect(wallet().withdrawnAmount).toBe(0);
  });
});

describe('checked, not a bug: F5 charge.refunded before payment_intent.succeeded (from review)', () => {
  it('the wallet ends the same in either order, because recalculation subtracts every REFUND row for the lender', async () => {
    const run = async (refundFirst: boolean) => {
      seed(1000);
      const success = piSucceeded('pi_1', 100000);
      const refund = chargeEvent('charge.refunded', 'pi_1', { amount: 100000, amount_refunded: 30000 });
      if (refundFirst) {
        await post(refund);
        await post(success);
      } else {
        await post(success);
        await post(refund);
      }
      ageAllRows(30);
      await WalletService.recalculateWalletBalance(LENDER);
      return [sum(payouts()), sum(refunds()), wallet().totalEarnings, wallet().availableBalance];
    };
    expect(await run(true)).toEqual(await run(false));
    expect(await run(true)).toEqual([900, 300, 600, 600]);
  });
});


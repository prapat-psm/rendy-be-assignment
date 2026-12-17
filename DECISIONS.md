# Decisions

Fill in one section per ticket. Short is fine; specific is better. Point at files, tests and numbers. If you ran out of time on something, say what you would do next and why.

## BE-1: Deposit stuck on "Payment processing"

- **Cause:**
- **Fix:**
- **Tests added:**
- **What I would do next:**

## BE-2: A lender approved a booking the renter had already cancelled

- **Cause:**
- **Fix:**
- **Tests added:**
- **What I would do next:**

## BE-3: Renter told the lender charged extra damage after a partial deposit deduction

- **Cause:**
- **Fix:**
- **Tests added:**
- **What I would do next:** (for example: bookings already affected in production)

## BE-4: Fully refunded booking still shows ฿0.01 of platform fee

Worked test first: each behaviour below has a red commit (test watched failing for the expected reason) followed by a green commit.

- **Cause:** two things in `factsFromRefund` (`src/modules/payment/ledger.ts`), plus one in where the fee came from.
  1. Every refund returned `floor(fee * amount / captured)` on its own. The provider returns the remainder on the refund that fully refunds the charge. ฿100.01 refunded as 3333 + 3333 + 3335: ledger 333 + 333 + 333 = 999, provider 333 + 333 + 334 = 1000, so 1 satang kept.
  2. A failed refund (`REFUND_REVERSED`) recomputed a share instead of taking back what that refund returned. With all three refunds above failing, the last reversal took back 333 instead of 334.
  3. Only dashboard refunds were recorded with the provider's own figure. Which refund "empties" the charge depends on the order refunds reached the provider; the ledger learns of refunds in any order (webhooks newest first, a refund whose own recording never ran), so the rule alone can split the fee differently from the provider and a later failure then takes back the wrong amount.
- **Fix:**
  - `feeReturnedByRefund` implements the provider rule. `applyRefund` (`ledger.repository.ts`) passes it the refunds already live on the PaymentIntent (REFUND entries not reversed, this one excluded).
  - A reversal takes back the `platform_fee` stored on that refund's REFUND entry.
  - `providerFeeReturned` reads `provider.refundFeeReturned` for every refund we record (webhook, pre-refund sync, lender refund, settlement refund), before the transaction. The provider's figure wins; the rule is the fallback. In the webhook path a failed read throws, so the provider redelivers. Right after our own `createRefund` a failed read falls back to the rule: the money has moved and must be recorded.
  - On legacy partial captures a zero-fee refund matching HOLD_RELEASED can distort the final-refund calculation. Exclude at most one matching entry when a genuine refund of that size must have returned a positive fee. Tiny refunds that round to zero still need BE-3 classification.
  - No migration: the schema is unchanged.
  - If the ledger already shows more fee returned than taken on a charge (only possible with data recorded by the old rule), `applyRefund` logs a warning with the intent and refund ids instead of silently clamping the remainder to 0.
- **Risks accepted (from review):**
  - Fallback after our own refund: if the provider fee read fails *and* a dashboard refund on the same charge has not reached the ledger yet, the rule can pick the wrong refund as the one that empties the charge (1 satang off), and the later webhook does not correct it because the refund is already booked. Needs two rare events at once; the fallback logs a warning with the refund id, which is what the reconciliation below would start from. The alternative (re-read the provider fee on every redelivered webhook and append a correction) costs a network call per redelivery and a new ledger kind; I would do it together with the backfill.
  - Every unrecorded refund webhook now reads the fee from the provider (before: only dashboard refunds). If the provider API is down those webhooks answer 500 and are redelivered later, which is the existing retry contract; recording our own refunds in the request path does not depend on it (fallback). `syncRefundsBeforeRefund` reads only refunds the ledger does not have yet, so the extra calls under the money lock are the same N as the refunds it already had to record.
  - The fee read right after our own refund runs inside the booking's money lock (the refund must be recorded before the next one is priced). A slow provider holds the lock longer and a concurrent refund gets CONFLICT. The caller limits this read to five seconds. The transport should also cancel outstanding requests on timeout. On timeout the existing fallback applies the rule. (The provider's create-refund response does not include the fee returned, so the extra read is needed.)
- **Tests added:** `tests/refund-fees.test.ts`, each comparing our ledger with what the provider keeps:
  - a stalled fee read reaches the five-second fallback, and a ฿60 capture with ฿40 released and ฿20 refunded leaves ฿4 in fees even when the fee lookup fails.
  - the ticket case (three partial refunds, fee kept 0);
  - all three refunds fail, the last one to fail takes back 334 (fee kept 1000);
  - two refunds whose webhooks arrive newest first, then the one that emptied the charge fails (667 kept on both sides);
  - the fee read fails right after our refund: the refund is still recorded with the rule and ends correct;
  - seeded random sequences of app refunds, dashboard refunds and failures, checked after every step (fails on the original code).
  - the same refund and failure webhooks delivered twice (under new event ids) change nothing;
  - a ledger that already shows more fee returned than taken logs a warning.
  - a refund whose first webhook arrives after it already failed at the provider nets to zero fee returned (REFUND records the provider figure, the reversal takes back the same figure);
  - a provider fee outside `0..fee left` is still recorded (the provider moved that money) but logged for ops;
  - unit tests of `feeReturnedByRefund` edge cases (nothing captured, zero amount, overshoot, inconsistent ledger).
  - The fake provider implements the provider's documented rule; the tests prove we agree with that rule, not with the real provider's rounding in every case.
  - Unit tests for the rule and the reversal in `tests/ledger.unit.test.ts`.
- **What I would do next:** backfill bookings already recorded: compare per charge `sum(REFUND.platform_fee) - sum(REFUND_REVERSED.platform_fee)` with the provider and append a correcting fact (append-only ledger, so a new kind such as `FEE_ADJUSTMENT`, which needs a migration extending the CHECK). With BE-3: the provider's own refund for the uncaptured part of a hold returns 0 fee, which the provider read now records; once BE-3 stops recording those as REFUND they also stop counting as live refunds in the rule.

## BE-5: A damage charge added during settlement is never collected

- **Design chosen:**
- **Alternatives considered, and why not:**
- **Trade-offs of the chosen design:** (what it costs: latency, user experience, complexity, failure modes, operations)
- **How it behaves when a message is dropped or delivered twice:**
- **Tests added:**
- **What I would do next:**

## BE-6: Settled bookings never show as completed

- **Cause:**
- **Fix:**
- **Tests added:**
- **What I would do next:**

## Anything else

Other bugs or risks you noticed, things you chose not to fix, assumptions you made.

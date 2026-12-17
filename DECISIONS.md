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

- **Cause:** With our account configuration the provider answers a partial capture with its own Refund object for the uncaptured part of the hold (no metadata of ours, webhook ~71 s later). `applyRefund` (`src/modules/payment/ledger.repository.ts`) booked it as a `REFUND`, but the ledger already had that money as `HOLD_RELEASED` from the captured PaymentIntent. So the ฿700 was counted twice: net paid = 25000 + 30000 - 70000 = -15000, the post-settlement reconcile set balance due to 70000 ("extra damage of ฿700.00"), and `isOutsideRefund` (no metadata) put it in `outside_refunds`. The existing settlement test passed only because it never delivered the webhooks.
- **Fix:**
  - `isHoldRemainderRefund` in `src/modules/payment/ledger.ts` selects possible remainders using these signals: no app metadata, on a hold whose capture the ledger knows, for exactly the `HOLD_RELEASED` amount, created within 60 s of the capture (either way), still live (not failed or cancelled), and at most one per hold. Each match is logged with a warning so a wrong match can be traced. A dashboard refund on the captured part (different amount, or later) is still a `REFUND` and still alerts ops.
  - Such a Refund is recorded as a new ledger kind `HOLD_REMAINDER_REFUND` (migration `007_hold_remainder_refund.sql` replaces the CHECK, matched by name first, then by a single unambiguous kind check, as `NOT VALID` so the large append-only table is not scanned under the ACCESS EXCLUSIVE lock; `008_validate_ledger_kind_check.sql` validates it under a lighter lock. Rollback only while no HOLD_REMAINDER_REFUND row exists, otherwise roll forward). `bookingMoney` ignores it, so it moves no money, but the refund is "known": `isRefundBooked` counts it, webhooks are idempotent on it, and the normal capture path avoids an outside-refund alert.
  - `syncRefundsBeforeRefund` (`refund-guard.ts`) leaves these refunds out of the provider's refunded total, otherwise every refund of ours on a partly captured deposit would fail with `LedgerBehindProvider`.
  - After partial capture, check the provider list for one candidate. Log unexpected candidate counts and ambiguous classifications. Failed webhook fee reads return 500 for retry without guessing. When the released amount could be a real refund, check the returned fee too. A positive fee identifies a real refund. Zero distinguishes a release only if an ordinary refund would return at least one satang. Otherwise keep the refund and alert ops. The webhook fallback also checks amount and creation time and alerts ops on ambiguous matches.
  - Accounts that do not send a remainder Refund are unaffected: nothing new is recorded.
- **Tests added:** `tests/partial-deduction.test.ts` (the ticket's booking end to end with webhooks delivered after 71 s: renter message, net paid 55000, balance 0, no BALANCE intent, no outside refund, ledger has no REFUND; same with webhooks reversed and delivered twice; the refund guard before the remainder webhook arrives; a later dashboard refund on the captured part still alerts). `tests/hold-remainder.unit.test.ts` (classification rules and that the fact moves no money). The original four integration tests failed on the baseline. A regression test delivers a dashboard refund before an equal release after a failed lookup and verifies both IDs and the refundable balance. Built test first (red, then green) in three cycles; the commit history shows each failing test before its fix.
- **What I would do next:** Repair bookings already affected: find `REFUND` entries with no app metadata on DEPOSIT intents whose amount equals that intent's `HOLD_RELEASED` and were created at the capture; move them to `HOLD_REMAINDER_REFUND` in a one-off migration (not an edit of the append-only ledger in code), close their `outside_refunds` rows, re-run `reconcileAfterSettlement` so the settlement outcome drops the false balance, cancel any open BALANCE PaymentIntent, and tell those renters. When a real refund could match a release, a positive provider fee identifies money returned. If both fees could be zero after rounding, record a refund and alert ops. This can overstate refunds for tiny releases. Also ask the provider whether the remainder Refund carries a marker we could match on instead of amount and time, and whether we can turn that account setting off.

## BE-4: Fully refunded booking still shows ฿0.01 of platform fee

- **Cause:**
- **Fix:**
- **Tests added:**
- **What I would do next:**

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

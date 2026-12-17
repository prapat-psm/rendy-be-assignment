# Decisions

Fill in one section per ticket. Short is fine; specific is better. Point at files, tests and numbers. If you ran out of time on something, say what you would do next and why.

## BE-1: Deposit stuck on "Payment processing"

- **Cause:** `shouldApplyStatus` (`src/modules/payment/status.ts`) only refused events that were *strictly* older than the status already applied. The provider sends `created`, `processing` and `requires_capture` of one checkout in the same whole second, so when they arrive newest first every one of them "wins" in turn and the projection ends on whichever came last (`processing` in the ticket's log). Settlement and release-on-cancel only act on deposits whose projected status is `requires_capture`, so the hold was skipped: no capture, the damage became a balance due, and the ฿1,000 stayed authorised until it expired. The ledger was fine (`HOLD_PLACED` is recorded from the snapshot regardless), which is why only the status and the settlement went wrong.
- **Fix:**
  - Same-second tie-break: when the incoming event has the same `created` second as the applied one, it is applied only if its status ranks higher (further along). Strictly newer events still win as before, and terminal statuses are still never left. `src/modules/payment/status.ts`.
  - The hourly worker refreshes charges still processing after five minutes, including same-second declines hidden by the rank rule. It pages by charge ID, checks provider time and status under the charge lock, and retries failed reads next run. It runs before ledger reconciliation so recovered money facts are visible in the same run.
  - Repair path for holds already stuck (and a guard if webhooks go missing): `syncPendingDeposits` (`src/modules/payment/deposit-sync.ts`) asks the provider for any deposit that is neither terminal nor `requires_capture` and applies the snapshot. Settlement calls it under the money lock before pricing, and release-on-cancel calls it before deciding which holds to release. It costs one provider call per such deposit, which includes checkouts the renter started and abandoned (`requires_payment_method`), not only stuck holds. A status read this way is the provider's answer now, so it wins a same-second tie even when it moves backwards (`source: 'provider_read'`).
  - A provider read has no provider time, so it keeps the `status_at` the charge already has instead of stamping our clock; a charge with no `status_at` yet gets the intent's own `created` (provider time, never later than any of its events). Otherwise a server clock running ahead of the provider would make a later provider event (stamped between the two clocks) look older and be refused, and the deposit would stick again.
  - Provider reads have no event timestamp. Newly discovered ledger facts use observation time, while status ordering retains provider time. Cancellation retries are bounded by the bus and exhausted messages go to dead letters. Settlement stops when a hold cannot be verified.
  - The read is compare-and-set: `applyPaymentIntent` gets the status the sync saw before the network call, and skips the status update if the locked row has changed since (a webhook landed while we waited). Otherwise an older read could win the same-second tie and put the hold back to `processing`. When the update is skipped, the sync reads the provider again (up to 3 reads) and then fails closed, so settlement never prices on a status it could not confirm.
  - If the provider can't be read, settlement fails and the lender retries; it does not go on with the stale status, because that is the bug itself (renter billed, hold left on the card). Release-on-cancel throws and the bus redelivers it. (AI review asked to catch and continue; I chose to fail closed and wrote down why.) I kept failing closed for abandoned checkouts too, because a stuck hold can also show as `requires_payment_method` (one of the 6 delivery orders ends there), so status alone can't tell a harmless abandoned checkout from a hold. Intents we created are not deleted at the provider, so a not-found is not an expected answer. Release-on-cancel does not take the money lock: `applyPaymentIntent` locks the charge row, and cancelling an already-cancelled hold is refused by the provider, so a race with settlement cannot double-act.
- **Tests added:** The initial TDD cases are followed by regression tests for review findings.
  - `tests/status.unit.test.ts`: same-second events never move the status back; a later second still can.
  - `tests/status.unit.test.ts`: a provider read wins a same-second tie, but not an older second or a terminal status.
  - `tests/deposit-webhook-order.test.ts`: the ticket's order (newest first) shows "Deposit held" and settlement captures ฿300 from the hold with nothing due; all 6 delivery orders end in "Deposit held"; a redelivered `processing` does not undo a hold; a deposit already stuck in `processing` (state set the way the old code left it) is captured at settlement and released on cancel; settlement refuses to run when the provider read fails and works on retry; the provider's answer wins in the same second as the stuck status; a webhook stamped after the stuck status but before our (skewed) read time still applies; release-on-cancel survives a provider error and releases the hold on redelivery. A webhook applied while the provider read is in flight is not overwritten by the older read. Unit tests also lock two deliberate behaviours: a same-second decline arriving by webhook is not applied, and unknown statuses never win a same-second tie.
  - Hourly tests cover a same-second decline with no later webhook, the five-minute threshold, isolation of a failed provider read and recovery on the next run. A replay can temporarily restore processing until the next refresh. Ignored regressions log at info level. Provider failures are logged and propagated during settlement and cancellation, while the scheduled worker counts errors and continues.
- **What I would do next:**
  - Affected bookings in production: run a one-off job that calls `syncPendingDeposits` for every booking with a non-terminal, non-`requires_capture` deposit so the booking page is right before settlement. For bookings already settled with a balance due while the hold was still authorised, list them for support (capture from the hold if it has not expired, and cancel the balance), since this cannot be fixed automatically after the renter may have paid.

## BE-2: A lender approved a booking the renter had already cancelled

- **Cause:** Three gaps in `logActivity` (`src/modules/booking/service.ts`).
  1. It never checked the booking's phase against `ACTIVITY_RULES[type].from`. That table only drew the buttons (`availableActions`), so a stale button was accepted and `request, cancel, accept` could be written (report 1).
  2. Nothing locked the booking. The README says booking takes its row `FOR UPDATE`, but no code did, so two decisions in the same second both read "requested" and both wrote (report 2).
  3. The renter's "is it paid?" check read the ledger before the transaction, without the lock, so a payment still being recorded was invisible (report 3). It also ran before any phase check, which is why a stale Cancel on a cancelled booking said "This booking is paid".
- **Fix:** Inside the transaction that writes the activity, `logActivity` now takes the booking row `FOR UPDATE` (`repo.lockBooking`), reads the phase under that lock, and refuses with `CONFLICT` anything the phase does not allow (`fitsPhase`, the same rule as the buttons). An ended booking (settled, declined, cancelled) answers "This booking has already ended (...)". The renter's paid check runs after that, on the same transaction. Payment records money holding the same row `FOR SHARE` (`ledger.repository.ts`, `recordFacts`), so a rent payment landing at that moment either commits first and the cancel gets `FORBIDDEN`, or waits until the cancel commits. Actor checks (`FORBIDDEN`) still come first. When cancellation commits first, recording a new rent payment also queues a refund in the same transaction. The worker synchronizes existing refunds under the booking money lock before refunding the outstanding amount. Migration 009 checks new decision inserts against history under the booking lock, including direct SQL writers. Existing history is preserved.
- **How it was built:** the initial nine cases were developed one behavior at a time (see the commit history: each `(red)` commit adds a test that fails for the expected reason, the next `(green)` commit is the smallest change that passes it). The report 3 test already passed once the lock was in; I confirmed it fails on the code before the lock and kept it as the regression test.
- **Tests added:** `tests/booking-decisions.test.ts`, 17 tests. Stale approve after cancel gets `CONFLICT` and no "approved" notification (report 1). Accept twice, decline after accept and return before handover get `CONFLICT` with no change. Co-hosts racing approve and decline: one `ok`, one `CONFLICT`, one decision (report 2, five rounds). Renter cancel while the payment transaction is held open with the rent written: the test commits only after Postgres shows the cancel blocked on that transaction (`pg_blocking_pids`), then expects `FORBIDDEN` (report 3, deterministic; it fails without the lock). Stale Cancel on a paid booking the lender cancelled: `CONFLICT`, "already ended". Edge cases: racing approve and cancel never gives cancel-then-accept, a double-tapped decline is recorded once, notes still work on ended bookings, `FORBIDDEN` still wins over `CONFLICT`. Six of the original nine failed on the baseline. Additional tests cover payment after cancellation, partial and full external refunds, a lost response, direct SQL writers, rejected actions leaving the outbox unchanged, concurrent refund deliveries, and a refund dead-lettered behind a busy lock that the hourly job then refunds exactly once.
- **Refund retries.** A waiting worker would occupy a pool connection that the lock holder needs to record the refund. Instead it tries the lock once and throws on contention so the bus retries. A retry reads existing provider refunds before issuing any remaining amount. If the bus gives up (5 attempts while a long settlement holds the lock) or drops the message, the hourly `sweepLateRentRefunds` (`payment/cancellation.ts`, run from `runScheduledJobs`) refunds it: the outbox row written in the same transaction as the late payment is the durable record that a refund is owed, so nothing depends on the bus. It logs a warning whenever it finds one, so a recurring dead letter shows up in the logs. Worst case the renter is refunded up to an hour late.
- **What I would do next:**
  - Find and repair existing bad histories (an activity after `cancel`/`decline`, or both `accept` and `decline`) with support.

## BE-3: Renter told the lender charged extra damage after a partial deposit deduction

- **Cause:**
- **Fix:**
- **Tests added:**
- **What I would do next:** (for example: bookings already affected in production)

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

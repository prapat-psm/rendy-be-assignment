# Decisions

Fill in one section per ticket. Short is fine; specific is better. Point at files, tests and numbers. If you ran out of time on something, say what you would do next and why.

## BE-1: Deposit stuck on "Payment processing"

- **Cause:**
- **Fix:**
- **Tests added:**
- **What I would do next:**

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

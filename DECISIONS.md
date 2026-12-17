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

Worked test-first: each cause below was a failing test committed on its own (`test(BE-6): ... (red)`) before the commit that fixed it (`fix(BE-6): ... (green)`).

- **Cause:** Nothing consumed `payment.booking.settled`. The booking's reaction (`src/modules/booking/settlement-reaction.ts`) existed but was left out of `src/app/subscriptions.ts` behind a TODO, so the booking never got its `settle` activity (phase stayed `returned`), `settlement_status` stayed `OPEN` (the bill stayed open to damage), and `booking.settled` was never announced (no "Your rental is complete"). Subscribing it was not enough, because the handler was not safe for the bus:
  1. The "already SETTLED?" check ran before the transaction, without a lock: copies delivered at the same moment all passed it and logged two `settle` activities and two `booking.settled` events.
  2. `booking.settled` was enqueued after the transaction committed: a crash in between left the booking SETTLED with no event, and every redelivery then answered `duplicate`, so the notification was lost for good.
  3. `notify` stored a notification per delivery, so a redelivered `booking.settled` told each side twice.
  4. A dropped `payment.booking.settled` was never recovered.
  5. It would settle a booking in any phase.
- **Fix:**
  - `app/subscriptions.ts`: subscribe `onPaymentSettled` as `booking.settlement-reaction`.
  - `booking/settlement-reaction.ts`: `applySettlement` takes the booking row `FOR UPDATE` (the same lock booking uses for changes), checks `settlement_status` and the phase under it, and writes the status, the `settle` activity and the `booking.settled` outbox row in one transaction. The booking's own state is the idempotency key, so a copy under another message id, or the catch-up job, is also a no-op. A message for a booking that is not `returned` throws, so the bus retries it and parks it in dead letters instead of acking it silently (payment reads `return_confirmed` before it settles, so this cannot be a message arriving early).
  - Set `makeDeps({ ..., config: { settlementNotificationsFrom: rolloutDate } })` to a fixed rollout instant. Older settlements still complete and publish their event, with notifications suppressed. Production requires this date via config or SETTLEMENT_NOTIFICATIONS_FROM. Use a fixed ISO timestamp across restarts. Notifications read the current settlement balance at delivery. Missing balances trigger retry.
  - `notification/service.ts`: `notify` inserts `(consumer, message_id)` into `processed_messages` and the notifications in one transaction; a copy hits the primary key (a concurrent one waits for the first to commit) and stores nothing. This applies to every topic `notify` handles.
  - `app/workers.ts`: the hourly jobs also run `catchUpSettlements`, which applies every finished settlement (`COMPLETED`/`COMPLETED_BALANCE_DUE`) whose booking is still `OPEN`. `runScheduledJobs` returns a new `settlementsCaughtUp` field next to the existing ones.
- **Tests added:** `tests/booking-settled.test.ts` (19 tests)
  - Completion: phase `settled`, one `settle` activity, one `booking.settled`, completion notification to both sides; the balance due appears in the renter's message; a new damage entry gets `CONFLICT`.
  - Duplicates: a later redelivery (guard; passed before the fix); three copies delivered concurrently; `booking.settled` delivered twice concurrently notifies once.
  - Crash halfway: a test trigger fails the `booking.settled` outbox insert; the booking is still `OPEN` with no activity and no event, and the redelivery completes it once.
  - Lost message: the booking stays `OPEN` until `runScheduledJobs`, which completes it; running the job again and then a late copy changes nothing (guard).
  - Edge cases: a message for a booking that is only accepted is refused (throws) and the booking is untouched; an unknown booking and an unreadable payload are ignored without throwing (guards).
  - Both delivery paths suppress notices before the configured cutoff, preserve the completion event and notify at the boundary. Tests verify production startup validation and a changed balance before delivery.
  - From the PR review: `notify` with nothing to send does not mark the message handled; the hourly catch-up skips settlements whose booking is not `returned` (no hourly error log), and takes at most 100 per run, oldest first. The activities that end 'returned' are derived from `bookingPhase` (`LEAVE_RETURNED`), so the query follows the lifecycle if an activity type is added.
- **What I would do next:**
  - BE-5 builds on this. `addBillEntry` still checks `settlement_status` outside the booking lock, so an entry can land between payment reading `charges_total` and this handler; that race is BE-5's design.
  - A finished settlement whose booking is not `returned` reaches dead letters through the bus, but the catch-up skips it; an alert on dead letters (or a daily report of such settlements) is still needed.
  - `notify` uses one consumer name for every subscription it serves. Each topic has one notification handler. Renaming the consumer would invalidate existing deduplication keys on replay. Give future independent channels their own keys.
  - Review `payment.release-holds-on-cancel` the same way for duplicate and concurrent delivery.

## Anything else

Other bugs or risks you noticed, things you chose not to fix, assumptions you made.

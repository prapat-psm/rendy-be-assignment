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

**Cause.** Two modules decide "is the bill still open?" from two different facts. Payment reads `charges_total` when it prices the settlement (`settleBooking`); the bill refuses entries only once `bookings.settlement_status = 'SETTLED'`, which booking sets when `payment.booking.settled` reaches it over the bus. Between the two, `addBillEntry` passes its check (read outside any transaction or lock) and commits an entry that no settlement accounts for, and nothing ever looks at it again (the hourly reconcile only looked at the ledger, not the bill).

- **Design chosen: close the bill synchronously, in the same transaction that prices it, and let it go down but not up afterwards.**
  1. *A fence owned by the bill.* New table `bill_closures` (`migrations/006_bill_closures.sql`, backfilled for settlements that already finished; a `FAILED` or `EXECUTING` one stays open, as it was, and the next Settle closes it). `settleBooking` takes the money lock, then calls `lockBookingAndPhase` inside the pricing transaction to lock the booking and verify it was returned. `closeLockedBill` reads the total and writes the closure before the settlement plan is stored in that transaction. The provider is called only after that commits, so the bill is never closed without the settlement that closed it (`bill_closures.settlement_id` is a deferred foreign key to `settlements`).
  2. *Every bill change goes through the same lock.* `addBillEntry` now does its checks inside its transaction, after `lockBookingAndPhase` (same row, `FOR UPDATE`). If the bill is closed, anything that raises it gets `CONFLICT` and the bill is unchanged. Because both sides serialise on one row, an entry is either committed before the closure (and is in the price, READ COMMITTED takes a fresh snapshot after the lock) or sees the closure. There is no third case, and it no longer depends on the bus at all. Phase is also read under the lock now.
  3. *Down is allowed and refunded automatically.* After closure the lender can still add a negative `ADJUSTMENT` (the existing `refundRenter` doc already says "after settlement the lender lowers the bill instead"). Payment squares up from state, not from the event: `squareUp` reads the bill and the ledger under the money lock, refunds what was paid beyond the bill (or shrinks the balance due), and records `chargesTotal` in the outcome. It runs (a) at the end of every settlement, which catches a correction made while the provider calls were running, (b) on `bill.entry_added` via the new consumer `payment.square-up-on-bill-change`, and (c) from the hourly `reconcileSettledBookings`, which now also picks settlements whose `outcome.chargesTotal` differs from the bill. A `bill.entry_added` for a negative entry that arrives while the settlement is still running (a positive one was accepted before the closure, so the settlement prices it, and it is acknowledged at once), or while another money operation holds the booking (the money lock is taken), is not acknowledged: the consumer throws and the bus delivers it again. A settlement left `EXECUTING` by a crash (status `EXECUTING`, lock free) is logged and the message acknowledged: retrying cannot help, and the lender's next Settle reprices from the current bill.
  4. *Old settlements are reported, not charged.* A settlement written before this fix has no `outcome.chargesTotal`, and its bill may be above what it priced (the ฿200 case). Charging the renter for that weeks later is a product and support decision, so the hourly job does not do it: `legacyBillsToReview` lists those bookings (priced total and current total), `runScheduledJobs` returns them and logs a warning. Any other squaring up of such a settlement (a late webhook, a lowered bill) prices it on at most what it originally priced and keeps it in that list, so the lost entry is never billed as a side effect.
- **Alternatives considered, and why not:**
  - *Collect late entries instead of refusing them* (settle optimistically, let the hourly/bus reconcile turn any later entry into a balance due). No lock and no CONFLICT, but the deposit hold is usually already released, so a ฿200 charge becomes "please pay ฿200" on a card that is no longer held. That is the worst collection path and a support ticket.
  - *Re-check the bill after executing and re-plan* (compare-and-swap on `last_entry_id`). Provider calls are not transactional: once a hold is released or captured you cannot "retry the plan". You would need a second capture that the provider does not allow.
  - *Mark SETTLING on the booking first via the bus* (booking acks before payment prices). Puts a bus round-trip (at-least-once, no ordering, can be dropped) in front of every Settle tap, plus a new state that the hourly job has to unstick. Same guarantee as the fence with far more moving parts.
  - *Serializable isolation / advisory lock shared by bill and payment.* Serializable would work but retries leak into every caller; the money advisory lock is held across provider calls (seconds), so making bill entries wait on it would block the lender's UI behind the provider. The row lock is held only for the closing transaction (milliseconds).
  - *Let payment write `bookings.settlement_status` directly.* Smallest change, but makes payment the writer of booking's state and fights BE-6, which needs booking to own the "settled" transition and its activity and notification.
- **Trade-offs of the chosen design:**
  - *UX:* a lender who adds damage after tapping Settle gets `CONFLICT` ("The bill is closed... you can only lower it now") instead of having it collected. That is the honest answer: the money has already moved. The client reloads.
  - *Coupling:* payment calls a bill function and the bill takes the booking row lock. Both already share the database and payment already read `bill_summary`; the closure is still the bill's own table.
  - *Latency:* one extra short transaction per settlement and a row lock per bill entry. Two entries on one booking now take turns (also fixes the "bill below zero" check, which two concurrent negative adjustments could slip past).
  - *A FAILED settlement keeps the bill closed.* A failure before the provider calls leaves no closure (one transaction). Once a provider call has been made, a failure or timeout cannot tell whether money moved, so the bill stays closed (I tried reopening it when the ledger had nothing new, and dropped it: a timed-out call may have gone through, and an unrelated webhook can move the ledger). The lender's next Settle reprices from the current bill (lowering works, raising does not), and the hourly job reports the settlement in `stuckSettlements` until then. A settlement counts as stuck when `FAILED`, or `EXECUTING` for over 15 minutes since `executing_since` (new column, set on every attempt, so a retry that is still running is not reported).
  - *Deploying.* Migration 006 leaves a settlement that is `EXECUTING` at deploy time open: it was started by the old code, which read the bill without a closure, so the old race exists for those few seconds. Deploy when no settlement is running (or drain the old workers first); the next Settle of such a booking closes its bill.
  - *Rollback.* The repository has no down migrations. Rolling back the code leaves `bill_closures` unused and harmless; drop it by hand if wanted.
- **How it behaves when a message is dropped or delivered twice:**
  - The fence does not use the bus, so a dropped `payment.booking.settled` (or BE-6 not having run yet) cannot reopen the bill.
  - A dropped `bill.entry_added`: the hourly job sees `bill_summary.charges_total` differ from the settlement's `outcome.chargesTotal` and squares up. A booking busy with another money operation is counted as `skipped` (not an error) and retried on the next run.
  - Duplicates, including concurrent ones: `squareUp` works out the refund from the bill and the ledger, not from the event, under the per-booking money lock. The copy that loses the lock throws so the bus redelivers, and on redelivery finds nothing to do. Refunds go through `syncRefundsBeforeRefund`, so a refund that reached the provider but crashed before the ledger write is found and not repeated.
- **How it was built:** test first, one cycle at a time (plan in `docs/superpowers/plans/2026-12-16-be5-settlement-never-loses-bill-entries.md`). Every `test(BE-5): ... (red)` commit was run and seen failing for the expected reason before the `fix(BE-5): ... (green)` commit after it.
- **Tests added:** `tests/settlement-bill-race.test.ts`, 22 tests.
  - The final `squareUp` is awaited inside the settlement error handler. A failed final refund marks the settlement FAILED immediately. A retry after a 5,000-satang adjustment refunds exactly once.
  - the production case: the lender adds ฿200 damage while payment is calling the provider → `CONFLICT`, bill unchanged, booking settled;
  - the other order: an entry transaction holds the row when Settle is tapped → the settlement waits, prices ฿450 and captures ฿200;
  - 20 randomized races of `settleBooking` vs `addBillEntry`: every entry is either refused or collected (`netPaid + balanceDue == bill`);
  - after settlement: raises refused; lowering ฿100 refunds ฿100 via the bus; with a balance due, lowering shrinks the balance and refunds nothing;
  - bus: the bill message dropped → the hourly job refunds; delivered three times concurrently → exactly one ฿100 refund; arriving while another money operation holds the booking → the handler throws, the bus redelivers, refunded without waiting for the hourly job;
  - a bill lowered while the settlement is calling the provider → the settlement it returns has already refunded the difference;
  - an entry lost before this fix (pre-BE-5 settlement, entry inserted straight into `bill_entries`): the hourly job charges nothing and reports it in `legacyBillsToReview`;
  - review follow-ups: the settlements insert fails → the bill stays open and the next Settle collects the damage added meanwhile; a bill lowered while the settlement is `EXECUTING` → redelivered and refunded once it finishes; a busy booking in the hourly job → `skipped`, not `errors`; a settlement left `EXECUTING` by a crash → the message is acknowledged, not retried until dead-lettered; a pre-BE-5 lost entry plus a lowered bill → no balance due, still in `legacyBillsToReview`; migration 006 leaves `FAILED` settlements open; stuck `EXECUTING`/`FAILED` settlements are reported by the hourly job.
- **What I would do next:**
  - Go through `legacyBillsToReview` in production (the ฿200 case) with support and decide per booking whether to bill the renter; if so, tell them first. `finish` notifies only on the first close, so a balance that appears later would be silent.
  - BE-3 interacts with this: the lowering tests use a full deposit capture, because with a partial capture `syncRefundsBeforeRefund` records the provider's refund object for the released part as a refund (the BE-3 bug) and the numbers go wrong. Re-run these tests with a partial capture once BE-3 lands.
  - Settlements stuck in `EXECUTING` (over 15 minutes) or `FAILED` are now returned by the hourly job (`stuckSettlements`) and logged as an error: their bill stays closed and a bill lowered meanwhile is refunded only when the lender settles again. Next: alert on that list, and give the lender (or ops) a "retry settle" path rather than retrying automatically, because a crash may have left provider steps half done.
  - Connections: a settlement holds one pooled connection for the money lock and takes a second for each query. This was already so before BE-5 (`refundRenter` and the old `settleBooking` did the same), but with as many concurrent money operations as the pool has connections they could all wait for a second one. Next: run the operation's queries on the lock's own connection, or size the pool for it.
  - The hourly query compares every finished settlement's bill with its outcome; it has the same shape as the existing ledger check (one indexed lookup per settlement), but it grows with the table. Next: limit it to settlements with a bill entry newer than their closure, and check `EXPLAIN ANALYZE` on production-sized data.
  - Show the closed state in the app (disable "Add damage" once Settle is tapped) so the CONFLICT is rare.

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

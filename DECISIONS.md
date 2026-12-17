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
  - Set `makeDeps({ ..., config: { settlementNotificationsFrom: rolloutDate } })` to a fixed rollout instant. Older settlements still complete and publish their event, with notifications suppressed. Without this option all settlements notify as before.
  - `notification/service.ts`: `notify` inserts `(consumer, message_id)` into `processed_messages` and the notifications in one transaction; a copy hits the primary key (a concurrent one waits for the first to commit) and stores nothing. This applies to every topic `notify` handles.
  - `app/workers.ts`: the hourly jobs also run `catchUpSettlements`, which applies every finished settlement (`COMPLETED`/`COMPLETED_BALANCE_DUE`) whose booking is still `OPEN`. `runScheduledJobs` returns a new `settlementsCaughtUp` field next to the existing ones.
- **Tests added:** `tests/booking-settled.test.ts` (17 tests)
  - Completion: phase `settled`, one `settle` activity, one `booking.settled`, completion notification to both sides; the balance due appears in the renter's message; a new damage entry gets `CONFLICT`.
  - Duplicates: a later redelivery (guard; passed before the fix); three copies delivered concurrently; `booking.settled` delivered twice concurrently notifies once.
  - Crash halfway: a test trigger fails the `booking.settled` outbox insert; the booking is still `OPEN` with no activity and no event, and the redelivery completes it once.
  - Lost message: the booking stays `OPEN` until `runScheduledJobs`, which completes it; running the job again and then a late copy changes nothing (guard).
  - Edge cases: a message for a booking that is only accepted is refused (throws) and the booking is untouched; an unknown booking and an unreadable payload are ignored without throwing (guards).
  - Both delivery paths suppress notices before the configured cutoff, preserve the completion event and notify at the boundary. With no cutoff configured, historical bookings can still send notices.
  - From the PR review: `notify` with nothing to send does not mark the message handled; the hourly catch-up skips settlements whose booking is not `returned` (no hourly error log), and takes at most 100 per run, oldest first. The activities that end 'returned' are derived from `bookingPhase` (`LEAVE_RETURNED`), so the query follows the lifecycle if an activity type is added.
- **What I would do next:**
  - BE-5 builds on this. `addBillEntry` still checks `settlement_status` outside the booking lock, so an entry can land between payment reading `charges_total` and this handler; that race is BE-5's design.
  - A finished settlement whose booking is not `returned` reaches dead letters through the bus, but the catch-up skips it; an alert on dead letters (or a daily report of such settlements) is still needed.
  - `notify` uses one consumer name for every subscription it serves. Each topic has one notification handler. Renaming the consumer would invalidate existing deduplication keys on replay. Give future independent channels their own keys.
  - Review `payment.release-holds-on-cancel` the same way for duplicate and concurrent delivery.

## Anything else

Other bugs or risks you noticed, things you chose not to fix, assumptions you made.

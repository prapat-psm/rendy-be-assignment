# Decisions

Fill in one section per ticket. Short is fine; specific is better. Point at files, tests and numbers. If you ran out of time on something, say what you would do next and why.

## BE-1: Deposit stuck on "Payment processing"

- **Cause:** `shouldApplyStatus` (`src/modules/payment/status.ts`) only refused events that were *strictly* older than the status already applied. The provider sends `created`, `processing` and `requires_capture` of one checkout in the same whole second, so when they arrive newest first every one of them "wins" in turn and the projection ends on whichever came last (`processing` in the ticket's log). Settlement and release-on-cancel only act on deposits whose projected status is `requires_capture`, so the hold was skipped: no capture, the damage became a balance due, and the ฿1,000 stayed authorised until it expired. The ledger was fine (`HOLD_PLACED` is recorded from the snapshot regardless), which is why only the status and the settlement went wrong.
- **Fix:**
  - Same-second tie-break: when the incoming event has the same `created` second as the applied one, it is applied only if its status ranks higher (further along). Strictly newer events still win as before, and terminal statuses are still never left. `src/modules/payment/status.ts`.
  - The hourly worker refreshes charges still processing after five minutes, including same-second declines hidden by the rank rule. It pages by charge ID, checks provider time and status under the charge lock, and retries failed reads next run. It runs before ledger reconciliation so recovered money facts are visible in the same run.
  - Repair path for holds already stuck (and a guard if webhooks go missing): `syncPendingDeposits` (`src/modules/payment/deposit-sync.ts`) asks the provider for any deposit that is neither terminal nor `requires_capture` and applies the snapshot. Settlement calls it under the money lock before pricing, and release-on-cancel calls it before deciding which holds to release. It costs one provider call per such deposit, which includes checkouts the renter started and abandoned (`requires_payment_method`), not only stuck holds. A status read this way is the provider's answer now, so it wins a same-second tie even when it moves backwards (`source: 'provider_read'`).
  - A provider read has no provider time, so it keeps the `status_at` the charge already has instead of stamping our clock; a charge with no `status_at` yet gets the intent's own `created` (provider time, never later than any of its events). Otherwise a server clock running ahead of the provider would make a later provider event (stamped between the two clocks) look older and be refused, and the deposit would stick again.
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

- **Cause:**
- **Fix:**
- **Tests added:**
- **What I would do next:**

## Anything else

Other bugs or risks you noticed, things you chose not to fix, assumptions you made.

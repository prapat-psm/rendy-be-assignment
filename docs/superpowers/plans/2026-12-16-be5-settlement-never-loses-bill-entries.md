# BE-5: Settlement that never loses bill entries — TDD plan

Workflow: superpowers `brainstorming` → `writing-plans` → `test-driven-development` (RED → verify RED → GREEN → verify GREEN → refactor) → `verification-before-completion`. One commit per RED and one per GREEN, so the history shows each test failing before the code that makes it pass.

## Problem (from the ticket and the code)

- `settleBooking` (payment) reads `charges_total` under its own money lock and prices the plan from it.
- `addBillEntry` (bill) refuses entries only when `bookings.settlement_status = 'SETTLED'`, which booking writes when `payment.booking.settled` arrives over the bus. The check runs outside any transaction or lock.
- Between the two, an entry is accepted that no settlement accounts for. Nothing ever looks at it again: the hourly `reconcileSettledBookings` only looks at ledger rows newer than the settlement's checkpoint, never at the bill.

## Root cause

Two modules answer "is the bill still open?" from two different facts, updated at different times and connected only by an at-least-once, unordered, droppable bus. There is no single point both sides serialise on.

## Design (chosen in brainstorming; alternatives in DECISIONS.md)

1. **Fence owned by the bill.** Table `bill_closures` (new migration 006). `closeBill(tx)` takes the booking row `FOR UPDATE`, writes the closure and reads `charges_total` *after* the lock. `settleBooking` prices from that value.
2. **Every bill change takes the same row lock** (`lockBill`) and checks the closure inside its transaction. Closed + raises the bill → `CONFLICT`, bill unchanged.
3. **Down is allowed after closure** (negative `ADJUSTMENT`). Payment squares up from state (bill + ledger), never from the event's delta: at the end of every settlement, on `bill.entry_added` (new consumer), and hourly (bill total ≠ `outcome.chargesTotal`).

## TDD cycles

| # | RED: test (file `tests/settlement-bill-race.test.ts`) | Expected failure on the code before | GREEN: minimal code |
|---|---|---|---|
| 1 | Entry added while payment is calling the provider → `CONFLICT`, bill unchanged. Entry transaction open when Settle is tapped → settlement waits and collects it. 20 randomized races: every entry refused or collected. | Entry accepted and never collected; settlement priced without the in-flight entry. | Migration 006, `lockBill`/`closeBill`, checks under the lock in `addBillEntry`, `settleBooking` prices from `closeBill`. |
| 2 | After settlement: a raise gets `CONFLICT`; lowering ฿100 refunds ฿100 automatically (via the bus); with a balance due, lowering shrinks the balance and refunds nothing. | Lowering refused with `CONFLICT` ("bill is locked"). | Allow negative entries on a closed bill; `squareUp`; `onBillEntryAdded` consumer. |
| 3 | `bill.entry_added` dropped → hourly job refunds. An entry lost before this fix → hourly job turns it into a balance due (later changed after review: reported in `legacyBillsToReview`, not charged). | Hourly job never looks at the bill. | `outcome.chargesTotal`; hourly query also selects settlements whose bill total differs. |
| 4 | Same message delivered 3× concurrently → exactly one refund. | (Regression guard; see the cycle's commit for whether it was red.) | Busy money lock → handler throws so the bus redelivers. |
| 5 | Bill lowered while the settlement is still calling the provider → the settlement it returns has already refunded. | Settlement closes on the bill it priced. | `settleBooking` ends with `squareUp` on the bill as it is now. |

Verification before completion: `npm run typecheck` and `npm test`, full output read, numbers quoted in the PR.

After the AI review on the PR, further red/green cycles were added in the same way (see the `test(BE-5): … (red)` / `fix(BE-5): … (green)` commits and section 7 of the PR description).

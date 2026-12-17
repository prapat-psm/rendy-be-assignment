# Code review: `review/webhook-router.ts`

`review/webhook-router.ts` is an excerpt of the first version of our payment webhook endpoint and the lender wallet, written before the code in `src/`. A colleague has asked you to review it as if it were a pull request about to go to production.

Write your review below. For each finding give the line or function, what goes wrong (a concrete scenario is best: which events, in which order, what money ends up where), how bad it is, and what you would do instead. Order them by severity. You do not need to rewrite the file.

The file is not compiled or run; its imports point at modules that no longer exist. Amounts from the provider are in satang; the old database stored baht as decimals.

## Findings

Verdict: **request changes, do not ship.** The endpoint can credit a lender's wallet with money that never arrived (forged events, deposits, duplicate events), it loses money events silently, and the wallet arithmetic hides debts. Most findings come from four root causes, which the summary at the end groups so they can be fixed once rather than line by line.

How this review was checked: every finding except 11 has a reproduction in `review/tests/webhook-router.review.test.ts`. It runs the old file unchanged (so, unlike the note above, the file is now run, though still not compiled into `src/`) against in-memory stand-ins for its `legacy/*` imports that keep Prisma's semantics (`undefined` in a `where` is ignored; calls interleave across awaits). Each scenario is checked twice: `BUG today` asserts the wrong numbers quoted below, and `BUG should` asserts the correct result with `it.fails`, so it runs on every run and goes red as soon as the bug is fixed. The correct expectations were written and run first (17 failures); that run corrected one claim (finding 5 first said ฿200.02, the real figure is ฿200.00). A green `npm run test:review` (no database) therefore confirms the bugs. The suite is evidence for this review, not a regression suite: CI runs it separately from `npm test` when the review suite, workflow or package files change, and the fake is only as faithful as its stated Prisma semantics. The fake is not Postgres: the race findings (3, 8) show that the code has no transaction, lock or unique key, not real lock timing.

Severity scale: **Critical** means money can be paid out that we never received, or anyone on the internet can move money. **High** means money is lost or misattributed in normal traffic. **Medium** means wrong numbers in edge cases, or a design that will bite as volume grows. **Low** means hygiene.

### 1. Critical: signature check is skipped when the secret is missing, and has no replay protection

**Where:** `registerWebhookRoutes`, line 89; `verifySignature`, lines 74-82.

**What goes wrong:** `if (env.WEBHOOK_SECRET && !verifySignature(...))` fails open. If `WEBHOOK_SECRET` is unset or empty in one environment (a new deploy, a renamed variable, a typo in the secret manager), every request is accepted unsigned. Anyone who learns or guesses a PaymentIntent id can then `POST /webhooks/payments` with `{"type":"payment_intent.succeeded","data":{"object":{"id":"pi_..."}}}`. `processWebhookEvent` marks the transaction `SUCCESS` and `applyPaymentSuccess` credits the lender `amount - fee`. A lender and a renter acting together (or one person with two accounts) book an expensive item, never pay, forge the event and withdraw the credit as a real bank payout. Even with the secret set, the HMAC covers only the body, with no timestamp, so a captured genuine event stays valid forever. For payment events the status guard at line 59 makes a replay harmless once the payment is `SUCCESS` or `FAILED`; the damage is in the handlers with no guard: replaying one captured `charge.refunded` inserts another REFUND row and debits the lender again each time (finding 5), and replaying an old `charge.failed` while a payment is still `PENDING` marks it `FAILED` for good (finding 7). Two copies at once also slip past the guard (finding 3).

**Verified by test:** `review/tests/webhook-router.review.test.ts`, F1: with the secret unset an unsigned forged success answers 200 and credits ฿2,250; replaying one signed `charge.refunded` three times creates three REFUND rows.

**Instead:** refuse to start, or answer 500 on every webhook, when the secret is missing. Use the provider's signature scheme with a signed timestamp and a tolerance window (Stripe-style `t=...,v1=...`), and record `event.id` so a replay is a no-op. Better still, do not trust the body for money at all: treat the event as a hint, then fetch the PaymentIntent from the provider API and act on what it says (the rewrite in `src/` takes the same view of webhooks as untrusted and late).

### 2. Critical: the lender is credited the amount we stored, not the amount the provider received, so deposits are paid out in full

**Where:** `applyPaymentSuccess`, lines 37-44; `processWebhookEvent`, line 64; the event mapping at lines 139 and 143 (line 143 reads only `obj.amount`, the amount we asked for; `amount_received` is never read).

**What goes wrong:** `applyPaymentSuccess(transaction)` credits from `transaction.amount`, the amount we stored when we created the payment. Switching it to `webhookEvent.data.amount` would not help, because the mapping at line 143 reads `obj.amount` (also the amount we asked for) and never `amount_received`: it would still credit ฿900 on a ฿300 capture. Both places need to change. For a manual-capture deposit hold that is wrong in two ways:

- Partial capture. Renter has a ฿1,000 hold, lender keeps ฿300 for damage. The provider sends `payment_intent.succeeded` with `amount_received = 30000`. We credit the lender ฿1,000 - ฿100 fee = ฿900, when the platform received ฿300 and should pay out ฿270. The lender can withdraw ฿630 of money that does not exist; the platform pays it from its own balance.
- Credit at authorisation. Line 139 maps `charge.succeeded` to `payment_intent.succeeded`. Assumption to confirm with the provider's docs: Stripe sends `charge.succeeded` when a manual-capture charge is *authorised* (`captured: false`), and capture comes later as `charge.captured`; the fake provider in `src/` sends no `charge.*` events. If this provider does the same, then the moment the renter's deposit is put on hold, the lender's wallet goes up by ฿900, even if the hold is later released in full and nothing is ever captured.

The same applies to any payment where the amount received differs from the amount stored (a later price change, a partially captured rent).

**Verified by test:** `review/tests/webhook-router.review.test.ts`, F2: ฿300 captured from a ฿1,000 hold credits ฿900; an uncaptured `charge.succeeded` credits ฿900.

**Instead:** never pay out a deposit on a payment event. Credit the lender from what was actually captured (the PaymentIntent's `amount_received`, or a charge's `amount_captured`, in satang; change the mapping at line 143 to read it, from the provider object or an API fetch), and only for captures, not authorisations. Ignore `charge.*` events for payments, or check `captured === true`. Keep the platform fee the provider actually took (`application_fee_amount`) rather than recomputing it (see finding 9).

### 3. Critical: two copies of the same success at the same moment pay the lender twice

**Where:** `processWebhookEvent`, lines 52-64; `applyPaymentSuccess`, lines 38-43.

**What goes wrong:** idempotency is a read (line 52), a check (line 59), then writes (lines 38 and 40), with no transaction, no row lock and no unique key. The provider sends events more than once and in parallel, and, worse, this file turns two *different* events for one payment into the same thing: `charge.succeeded` (line 139) and `payment_intent.succeeded` are, on Stripe, both sent for a successful card payment at about the same time (to confirm for this provider, as in finding 2). Scenario: ฿2,500 rent. Request A (`charge.succeeded`) and request B (`payment_intent.succeeded`) both read the transaction as `PENDING`, both pass line 59, both call `applyPaymentSuccess`. Two `PAYOUT` rows of ฿2,250 are created and the wallet shows ฿4,500. How often this happens is not measured. It needs no attacker: if the provider sends both events close together it happens in normal traffic, and even if it does not, two copies of one redelivered event at the same moment do the same (finding 8 shows that for payouts).

**Verified by test:** `review/tests/webhook-router.review.test.ts`, F3: the two success events sent together create two ฿2,250 payouts.

**Instead:** make the state change itself the guard, inside one database transaction: `UPDATE transaction SET status='SUCCESS' WHERE id=$1 AND status='PENDING'` and only create the payout if exactly one row was updated; or take the row `FOR UPDATE` before checking. Add a unique constraint on the payout (for example one `PAYOUT` per source transaction) so a bug elsewhere fails loudly instead of paying twice. Record processed `event.id`s in a table with a unique key, written in the same transaction as the money change.

### 4. Critical: every failure answers 200, so money events are lost and half-applied changes are never finished

**Where:** lines 112-115, 130-133, 150-153 (catch blocks that return 200), and lines 53-56 and 99-101 (not found, return 200).

**What goes wrong:** the provider retries only when we answer non-200. This handler answers 200 to everything, including database errors. Combined with the non-atomic writes in finding 3:

- A database blip during `payment_intent.succeeded`: line 38 commits `SUCCESS`, line 40 throws. We answer 200; the provider never retries; and even a manual replay would stop at line 59 because the status is already `SUCCESS`. The renter paid, the booking shows paid, the lender is never credited, and nothing alerts anyone (one `logger.error` line).
- `recalculateWalletBalance` throws `Wallet not found` (line 165) if a lender's wallet row can be missing (the excerpt does not show when wallets are created; if it is lazily, on first payout, this happens on every new lender). Payment is recorded, wallet is stale, 200 is returned.
- The webhook arrives before our own row is committed. The provider can deliver `payment_intent.succeeded` before the request that created the PaymentIntent has committed its `transaction` row. Line 53 finds nothing, logs a warning and returns 200. That payment is never recorded.
- A `charge.refunded` that fails to save is dropped, so the lender keeps money the renter was refunded.

**Verified by test:** `review/tests/webhook-router.review.test.ts`, F4: a DB error on the payout insert answers 200, the redelivery is skipped and no payout is ever created; an event for an uncommitted row answers 200.

**Instead:** answer 2xx only after the event is durably stored. The robust shape is: verify signature, insert the raw event into a `webhook_events` table keyed by `event.id` (on conflict do nothing), answer 200, and process from that table in a worker that retries until it succeeds and alerts after N attempts. If processing stays inline, answer 500 on any error so the provider retries, and make every handler idempotent (finding 3) so the retry is safe. "Transaction not found" should be a retry, not a drop.

### 5. High: `charge.refunded` debits the lender the cumulative refund every time, and the gross amount including our fee

**Where:** lines 120-134; `recalculateWalletBalance`, lines 169-171.

**What goes wrong:**

- `charge.amount_refunded` is the **running total** refunded on the charge, not the amount of this refund. A ฿100.01 booking refunded in three parts (฿33.33, ฿33.33, ฿33.35) produces three events with `amount_refunded` 3333, 6666 and 10001, so we create REFUND rows of ฿33.33 + ฿66.66 + ฿100.01 = ฿200.00. The lender, who was credited ฿90.01 for that booking, is debited ฿200.00, more than twice what they earned on it.
- No idempotency: each redelivery of the same event inserts another REFUND row (there is not even a check like the one in `processWebhookEvent`).
- The lender is debited the full refund, but they were only ever credited `amount - fee`. This part depends on the provider's fee rule, unlike the cumulative-amount bug above, which is wrong whatever the rule. The README gives the rule as fact (BE-4, the provider's support answer: each partial refund returns "a proportional share of the application fee, rounded down", and the last refund returns the rest), so the provider gives our fee back with each refund, so the platform's share should come back out of the platform's fee, not the lender's earnings. For a full refund of ฿100.01 the lender should lose ฿90.01, not ฿100.01.
- The comment says "Refunds made from the provider dashboard", but `charge.refunded` fires for **every** refund, including those our app makes through the API. If the app path also records a REFUND (it should), every app refund is counted twice.
- Order with the payment does not matter here: a `charge.refunded` that arrives before `payment_intent.succeeded` gives the same wallet as the normal order, because `recalculateWalletBalance` subtracts every REFUND row for the lender (checked by test). The cumulative-amount and fee bugs above apply in both orders.
- A refund that later fails (`refund.updated` / `charge.refund.updated` with `status=failed`) is never reversed, so the lender stays debited for money the renter never got back.

**Verified by test:** `review/tests/webhook-router.review.test.ts`, F5: the three refunds create REFUND rows of ฿33.33, ฿66.66 and ฿100.01 (฿200.00); a redelivery records the refund twice.

**Instead:** record refunds per refund object (`re_...`), keyed uniquely by the refund id, from `refund.created` / `refund.updated` events or by listing the charge's refunds. Store the amount of that refund and the fee the provider returned with it (in satang), debit the lender `refund amount - fee returned`, and reverse both when the refund's status becomes `failed`. Recognise our own refunds by metadata so app and dashboard refunds are recorded once.

### 6. High: payouts for the platform account are booked against an arbitrary lender's wallet

**Where:** line 98 (payouts), line 52 (payments) and line 123 (`charge.refunded`).

**What goes wrong:** `event.account` is only present on events from a connected account. For a payout of the platform's own balance (or any event sent without `account`) it is `undefined`, and in Prisma `where: { providerAccountId: undefined }` means *no filter*, so `findFirst` returns the first payment account in the table. The platform's ฿500,000 weekly payout is then recorded as a withdrawal by that lender: their `withdrawnAmount` goes up by ฿500,000 and `availableBalance` is clamped to 0 (line 224). They can no longer withdraw their real earnings, and the error is invisible. The same Prisma trap exists at line 52 whenever `providerTransactionId` is undefined (a `charge` event with no `payment_intent` field; a JSON `null` does not trigger it, because `null` is a real filter): `findFirst` returns some unrelated transaction and may mark it paid. Line 123 has the same trap: a `charge.refunded` whose charge has no `payment_intent` field matches the first transaction in the table, and lines 125-128 record a REFUND against that unrelated booking's lender, who is debited for someone else's refund.

**Verified by test:** `review/tests/webhook-router.review.test.ts`, F6: a platform `payout.paid` without `account` books ฿500,000 as the lender's withdrawal; a charge with no `payment_intent` field marks an unrelated payment `SUCCESS` and credits its lender. A `charge.refunded` with no `payment_intent` field debits the unrelated lender ฿500.

**Instead:** validate the event shape before using it (a schema per event type), reject or ignore events with missing ids explicitly, and never pass a possibly-undefined value into a `where`. Separate platform-account events from connected-account events by the presence of `account`.

### 7. High: a failure is treated as final, so a renter who retries with another card is never recorded as paid

**Where:** lines 59-67.

**What goes wrong:** a card decline is not final for a PaymentIntent: the intent goes back to `requires_payment_method` and the renter can try another card. Scenario: first card declined, provider sends `charge.failed` (and `payment_intent.payment_failed`). Line 141 maps the charge to its PaymentIntent and line 66 marks the transaction `FAILED`. The renter's second card succeeds; `payment_intent.succeeded` arrives; line 59 sees `FAILED` and returns. The renter was charged, the booking stays unpaid (and may be auto-cancelled), the lender is never credited, and support has to reconcile by hand. The same happens when events arrive out of order (`payment_failed` for an earlier attempt delivered after the success is fine, but success delivered after a stale failure is not).

Matching by substring (`includes('succeeded')`, `includes('failed')`, `includes('decline')`) makes this worse: any present or future event type containing those words is routed to the payment path, for example `refund.failed` or a dispute event, and acts on whatever row its id happens to match.

**Verified by test:** `review/tests/webhook-router.review.test.ts`, F7: `charge.failed` then `payment_intent.succeeded` leaves the payment `FAILED` with no payout.

**Instead:** use an explicit allow-list of event types with one handler each. Do not treat `payment_failed` as terminal; `SUCCESS` is the only terminal state for a payment, and `canceled` for a hold. Better, derive state from the provider object's `status` (or a fresh API fetch) instead of from the event type and arrival order, since events arrive late, twice and in any order.

### 8. High: payout events are not idempotent under concurrency, and a payout that fails after it was paid is ignored

**Where:** `recordWebhookWithdrawal`, lines 194-230; route lines 95-117.

**What goes wrong:**

- `payout.paid` then `payout.failed`: banks can return a payout days after it was reported paid, and the provider then sends `payout.failed` for the same `po_...`. Line 203 finds the existing COMPLETED row and returns `null`. Our wallet says the lender withdrew ฿5,000; the money is back in their provider balance, and they cannot withdraw it again through us. The lender is out ฿5,000 until someone notices.
- Two copies of `payout.paid` at once both pass line 202 and create two `payoutRequest` rows, so the withdrawal is counted twice by both line 225 and the next recalculation (line 173).
- Lines 220-227 read the wallet and write `available - amount`, `withdrawn + amount` without a lock, racing with `recalculateWalletBalance` (which rewrites the same columns from scratch). Whichever writes last wins, so the wallet can show a balance that matches neither.
- `payout.failed` then `payout.paid` (the reverse order, which out-of-order delivery produces): the first event creates the row as `FAILED`, line 203 skips the `paid`, so ฿5,000 left for the lender's bank but `withdrawnAmount` stays 0 and the lender can withdraw it again.
- `requestedAt: new Date()` records the webhook time as the time the lender asked for the money.

**Verified by test:** `review/tests/webhook-router.review.test.ts`, F8: `payout.paid` then `payout.failed` leaves the payout `COMPLETED` and ฿5,000 withdrawn; two concurrent copies create two rows; `payout.failed` then `payout.paid` leaves the payout `FAILED` and nothing withdrawn.

**Instead:** one row per provider payout with a unique key on `providerTxId`, upserted with the provider's current status in both directions (`paid` → `failed` must restore the balance; `failed` arriving before `paid` must not stop the later `paid`). Read the payout from the provider API when unsure which is current. Do not maintain the wallet incrementally here at all: let the ledger rows be the truth and compute balances from them (see finding 10).

### 9. Medium: money is floating-point baht, and the platform fee rounds the wrong way

**Where:** `platformFeeBaht`, lines 28-31 (the rule is in the README, "Conventions and platform facts": 10% of every amount, rounded down); lines 41, 103, 126, 143, 168-186.

**What goes wrong:** the platform rule is that the fee is 10% **rounded down** to the satang. `Math.round(totalBaht * rate * 100) / 100` rounds half up, and on floats: for ฿100.05, `100.05 * 0.1 * 100` is `1000.5000000000001`, so the fee is ฿10.01 instead of ฿10.00 (likewise ฿20.05 → ฿2.01, ฿33.35 → ฿3.34). The lender is underpaid one satang on a fraction of bookings, and our fee no longer matches the `application_fee_amount` the provider actually took, so reconciliation never balances. Sums of `Number(t.amount)` over thousands of rows (lines 168, 170, 174, 178) accumulate float error, and `tx.amount - fee` (line 41) can store values like `90.00999999999999`. Question for the author (not verified, the old env module is not in the excerpt): is `env.PLATFORM_FEE_PERCENT` parsed to a number? If it is the raw environment string, `/ 100` coerces it today, but a value like `"10%"` or an empty string would give `NaN` fees with no error.

**Verified by test:** `review/tests/webhook-router.review.test.ts`, F9: `platformFeeBaht` gives 10.01 for ฿100.05, 2.01 for ฿20.05 and 3.34 for ฿33.35.

**Instead:** integer satang everywhere (`bigint` or integer columns), fee as `Math.floor(amount * 10 / 100)` on integers, or better, read the fee the provider actually charged from the event. Parse and validate configuration once at start-up.

### 10. Medium: the wallet hides debts and does not hold back money that can still be refunded

**Where:** `recalculateWalletBalance`, lines 163-191.

**What goes wrong:**

- `Math.max(0, payoutSum - refundDebit)` (line 171) and `Math.max(0, availableBalance)` (line 186) throw debt away. Scenario: lender earns ฿900, withdraws ฿900, then the renter is refunded ฿1,000 from the dashboard. The true position is -฿1,000 (or -฿900 with fee returned); the wallet shows ฿0. The lender's next ฿900 booking shows ฿900 available and can be withdrawn, so the platform never recovers the earlier ฿1,000.
- `pendingBalance` (line 178) is the gross of recent payouts, not net of refunds on those same bookings, and the hold-back period counts from when the renter *paid*, not from when the rental ended. A 14-day rental paid today is withdrawable after `PAYOUT_WITHHOLDING_DAYS` even though cancellation and refunds are still possible, which is how the negative balances above happen.
- The function reads three tables and writes the wallet outside a transaction. Two concurrent calls (two webhooks for the same lender) can each read a different snapshot and the older one can write last, leaving a stale wallet until the next event.
- It scans the lender's entire history and filters REFUND rows by a JSON path (`metadata.lenderId`) with no index, on every money event. Fine with 100 rows; slow and lock-heavy with 100,000.

**Verified by test:** `review/tests/webhook-router.review.test.ts`, F10: earn ฿900, withdraw ฿900, refund ฿1,000 leaves `availableBalance` and `totalEarnings` at 0.

**Instead:** an append-only ledger in satang with a signed amount per entry (earning, fee, refund debit, fee returned, payout, payout reversed), keyed to the booking and the provider object. The balance is `SUM(amount)` and is allowed to be negative; withdrawals are refused while it is. Release earnings to "available" based on booking state (settled), not on a timer from payment. Store `lenderId` as a real column on refund rows. If a cached wallet row is kept, update it in the same transaction as the ledger insert, under a row lock.

### 11. Low: no audit trail and weak logging

**Where:** throughout; lines 54, 100, 113, 131, 151.

**What goes wrong:** `event.id` is never stored and the raw event is not kept, so when support asks "why does this lender's wallet say ฿4,500?" there is nothing to replay or compare against the provider. Line 151 logs only `error.message`, dropping the stack. Several fields are computed and unused (`status`, `amount`, `metadata` in `WebhookEvent`), and `data: { object: any }` turns off type checking exactly where the money comes in, which is how findings 2, 5 and 6 got through.

**Instead:** store every received event (id, type, created, account, raw body, processing status and error) and alert on events that stay unprocessed. Log with the event id and the stack. Type each handled event with a validated schema.

## Summary: root causes and what I would ask for before merge

| Root cause | Findings | Fix once |
|---|---|---|
| The event body is trusted as fact, and arrival order is trusted as event order | 1, 2, 6, 7 | Fail-closed signature with timestamp; allow-list of types with validated schemas; act on the provider object's state (or an API fetch), not the event name |
| Not idempotent, not atomic | 3, 5, 8 | Store `event.id` uniquely; unique keys on provider object ids (`pi_`, `re_`, `po_`); each event's writes in one transaction with a conditional update or row lock |
| Errors are swallowed with 200 | 4 | Persist first, process with retries, alert on failures; 500 on errors if processing stays inline |
| Money as float baht with a mutable wallet | 9, 10 | Integer satang append-only ledger; balance is a sum, may be negative; fee from the provider |

Tests I would want with the fix: the same success delivered twice concurrently (one payout); `charge.succeeded` and `payment_intent.succeeded` together (one payout); partial capture of a deposit (lender credited the captured amount net of the provider's fee); three partial refunds and one failed refund (lender debit equals refunds net of returned fee); a DB error mid-event (non-200, and a redelivery completes it); `payout.paid` then `payout.failed` and the reverse order (status follows the provider); an unsigned request with the secret unset (rejected).

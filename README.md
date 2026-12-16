# Lendlot backend: take-home

Lendlot is a peer-to-peer rental marketplace. Lenders list things they own (cameras, tents, power tools); renters book them for a few days. The renter pays rent plus shipping up front, and a refundable deposit is held on their card. When the item comes back, the lender inspects it and settles the booking: the deposit is released in full, or the lender keeps part or all of it for damage. Anything the deposit cannot cover becomes a balance the renter pays.

This repository is the backend: booking, bill, payment and the message bus between them. It is small but real, written by several people over a few months, and it has bugs. Six tickets from our tracker are below. We would like you to work them the way you would at work.

You may use any tools you like, including coding agents. Plan for 2 hours. If you run out of time, tell us in `DECISIONS.md` what you would do next. That is worth more than a rushed fix.

## Running it

You need Node 22 and Docker.

```sh
npm ci
npm run db:up      # Postgres 16 on localhost:54329 (set PGPORT to change it)
npm test           # every test file creates and migrates its own schema
npm run typecheck
```

`npm run migrate` applies `migrations/*.sql` to the default schema if you want to poke at the database by hand. Tests read `DATABASE_URL` (default `postgres://postgres:postgres@localhost:${PGPORT:-54329}/lendlot`). `npm run db:down` removes the container and its data.

## How the code is laid out

| Path | What it is |
|---|---|
| `src/api/` | The public surface: plain async functions taking `(deps, { userId }, input)`. An HTTP adapter (not in this repo) calls these after authentication. |
| `src/modules/booking/` | Bookings and their activities. A booking has no status column; its phase is derived from its activities (`lifecycle.ts`). |
| `src/modules/bill/` | Bill entries (rent, shipping, damage, adjustments) and `charges_total`, exposed to other modules through the `bill_summary` view. |
| `src/modules/payment/` | Charges, the money ledger, webhooks from the payment provider, refunds, and settlement. |
| `src/modules/listing/`, `src/modules/notification/` | Listing search, and the notifications users see in the app. |
| `src/infra/` | Postgres, the transactional outbox, the in-process message bus, and the fake payment provider. |
| `src/app/` | Wiring: `deps.ts`, who subscribes to which topic (`subscriptions.ts`), the worker loop and the hourly jobs (`workers.ts`). |
| `src/dev/scenario.ts` | Ready-made situations (a booking paid, held, returned...) for tests and experiments. |
| `migrations/` | Plain SQL, applied in name order. Add new files; do not edit applied ones. |
| `review/` | Old code for the review task. Not compiled. |

### Conventions and platform facts

- **Money** is integer satang everywhere (`฿1.00` = 100). The platform fee is 10% of every amount the renter pays and of every deposit amount captured, rounded down.
- **Errors.** The api layer only throws `AppError` with a code: `BAD_REQUEST`, `NOT_FOUND`, `FORBIDDEN` (this caller may never do this), `CONFLICT` (valid request, but the booking has moved on or someone else got there first; the client reloads and decides again).
- **The bus.** Modules talk through events. A change and its event are written in one transaction (`infra/outbox`); the worker publishes outbox rows to the bus. The bus delivers each message to each subscriber **at least once, in no promised order**, sometimes twice at the same moment, and redelivers when a handler throws. `src/infra/outbox/bus.ts` simulates all of that.
- **The payment provider** (`src/infra/provider/fake-provider.ts`) behaves like the real one for everything we use: PaymentIntents (automatic payments, and manual-capture deposit holds), partial capture, refunds with ids `re_...`, refunds made by hand in the provider dashboard, and webhooks. Webhook `created` times are **whole seconds**. Webhooks arrive late, more than once, and in any order. Answering anything but 200 makes the provider send the event again later.
- **Locks.** Booking takes its row `FOR UPDATE` to change a booking. Payment records money holding the booking row `FOR SHARE`, and runs settlements under a per-booking advisory lock (`payment/money-lock.ts`).

## The tickets

Work each ticket as you would at work: find the cause, fix it, and prove it with tests. Tickets describe what people saw; they do not say where the bug is, and some of them touch each other.

### BE-1: Deposit stuck on "Payment processing", damage billed to the renter

Reported by support.

Some renters' booking pages show the deposit as "Payment processing" hours after checkout. The provider dashboard shows those deposits as authorised and uncaptured, as they should be. When the lender settles one of these bookings with a damage charge, the damage is not taken from the deposit: the renter gets "The lender charged extra damage of ฿300.00. Please pay the balance." and the ฿1,000 hold stays on their card until it expires. Roughly 1 in 40 deposits.

Our webhook log for one affected booking (left column is when we received each event):

```
10:02:11.204  evt_..81  payment_intent.amount_capturable_updated  created=1767348130  status=requires_capture         -> 200
10:02:11.377  evt_..80  payment_intent.processing                 created=1767348130  status=processing               -> 200
10:02:11.402  evt_..79  payment_intent.created                    created=1767348130  status=requires_payment_method  -> 200
```

Expected: the deposit shows "Deposit held", and settlement takes the damage from it.

### BE-2: A lender approved a booking the renter had already cancelled

Three reports this week.

1. A renter cancelled a request at 14:03. The lender had the request open since before and tapped Approve at 14:05. The renter got "Your booking was approved. Pay now to confirm it." The booking history now shows `request, cancel, accept`.
2. Two co-hosts share a lender account. One approved a request and the other declined it within the same second. The booking has both an accept and a decline, and the renter got both notifications.
3. A renter cancelled at the same moment their rent payment went through. The cancel was accepted, although a renter cannot cancel a paid booking (only the lender can, and the lender refunds them). Support refunded by hand.

Also, a renter opened an old booking that had already been cancelled by the lender, pressed a stale Cancel button and was told "This booking is paid; ask the lender to cancel it". They should be told the booking has already ended.

Expected: a booking gets one decision; anything that no longer fits what has happened to the booking is refused with `CONFLICT` and changes nothing; the paid rule holds even when the payment lands at the same moment as the cancel.

### BE-3: Renter told the lender charged extra damage after a partial deposit deduction

A one-day booking: rent ฿200 plus shipping ฿50, paid in full, and a ฿1,000 deposit held. After the return the lender found damage, added a ฿300 damage charge and settled.

Expected: ฿300 taken from the deposit, ฿700 released, nothing owed, and the renter sees "The lender deducted ฿300.00 from your deposit. ฿700.00 was released to your card."

Actual: a minute later the renter sees "The lender charged extra damage of ฿700.00. Please pay the balance." with a Pay button, and ops got an "outside refund" alert for ฿700 on the same booking.

The ledger for the deposit's PaymentIntent:

```
HOLD_PLACED      100000
HOLD_CAPTURED     30000
HOLD_RELEASED     70000
REFUND            70000   re_...   (no metadata, recorded 71 s after the capture)
```

plus a `PAYMENT 25000` on the rent PaymentIntent. Payment's own numbers: net paid = 25000 + 30000 - 70000 = -15000, balance due = 55000 - (-15000) = 70000.

We have not seen this on every partial deduction; the provider says whether it sends a refund object for the released part of a capture depends on the account configuration.

### BE-4: Fully refunded booking still shows ฿0.01 of platform fee

From a lender, via support.

A booking for ฿100.01 was refunded to the renter in three parts from the Lendlot app: ฿33.33, ฿33.33 and ฿33.35. The lender's statement shows the booking fully refunded but a platform fee of ฿0.01 still kept. The provider dashboard says the whole ฿10.00 fee was returned.

The provider's support answered: "For each partial refund we return a proportional share of the application fee, rounded down. The refund that fully refunds the charge returns whatever fee remains. If a refund later fails, the fee it returned is taken back."

Expected: for any sequence of refunds, including one that later fails, the fee our ledger says was returned matches what the provider returned.

### BE-5: A damage charge added during settlement is never collected (design task)

From the product manager. This one has no single right answer; we want to see your design and your reasoning.

Payment prices a settlement from the bill's `charges_total`, under its own lock. The bill refuses new entries only once booking knows the booking is settled. Between payment reading the bill and booking learning of the settlement, a lender can still add an entry. That entry is on the bill but not in the settlement, and nobody ever collects it. We found one in production: a ฿200 damage charge added while the lender's first "Settle" tap was still being processed.

What must be true when you are done:

- A bill entry can never be lost. Either the lender who adds it gets `CONFLICT` (and the bill is unchanged), or the settlement collects it.
- If the bill goes down after the settlement (the lender lowers a damage charge), the renter is refunded the difference automatically.
- Nothing is lost if a bus message is dropped. (It happens; the hourly jobs in `src/app/workers.ts` exist for that.)
- A test that races the two transactions.

Write down in `DECISIONS.md` which design you chose, what else you considered, and what each costs.

### BE-6: Settled bookings never show as completed

From the lender team.

After a lender settles a booking, payment shows it settled, but the booking stays in "Returned" in the lender's dashboard forever, the Completed tab is empty, and the renter never gets the "Your rental is complete" notification. The lender can also keep adding damage charges to a booking that was settled weeks ago.

When you fix it, keep in mind that the bus redelivers messages, sometimes two copies at once, and that a handler can crash halfway.

## What to hand in

1. Make your own **private** copy: click **Use this template**, then **Create a new repository**, choose your own account and set it to **Private**. Cloning this repository and pushing to a new private repository of your own works too. Please don't fork it: a fork of a public repository is public, so your solution would be visible to everyone.
2. Commit your work there. Small commits with clear messages help us follow your thinking.
3. When you are done, add the GitHub user `actingcoach` as a collaborator on your repository (Settings, then Collaborators), and reply to our email with the link.

What we look for in your repository:

1. Code and tests for the tickets. Add tests that would have caught each bug. Keep the existing tests passing.
2. `DECISIONS.md`, filled in: per ticket the cause, the fix, the tests you added, and what you would do next. For BE-5, your design, the alternatives and the trade-offs.
3. `REVIEW.md`: a code review of `review/webhook-router.ts`, an excerpt of the first version of our payment webhook and lender wallet. Instructions are in the file.

We will run more tests against your code. Keep the functions in `src/api/`, the helpers in `src/dev/scenario.ts` and the fake provider's interface working as they are; adding to them is fine. Add new migrations rather than editing the existing ones.

After you hand in, we will have a 30-minute video call covering this exercise and the other one. You walk us through some of your fixes in each, and make one small change live in one of them, with screen sharing. Use AI as much as you like for the take-home; during the live change, please work without it (docs and search are fine). Have the project running before the call. Make sure you can explain every line you submit.

Questions are welcome, but if something is unclear, decide, write down what you decided and why, and carry on.

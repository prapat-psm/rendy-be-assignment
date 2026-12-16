# Code review: `review/webhook-router.ts`

`review/webhook-router.ts` is an excerpt of the first version of our payment webhook endpoint and the lender wallet, written before the code in `src/`. A colleague has asked you to review it as if it were a pull request about to go to production.

Write your review below. For each finding give the line or function, what goes wrong (a concrete scenario is best: which events, in which order, what money ends up where), how bad it is, and what you would do instead. Order them by severity. You do not need to rewrite the file.

The file is not compiled or run; its imports point at modules that no longer exist. Amounts from the provider are in satang; the old database stored baht as decimals.

## Findings

1.

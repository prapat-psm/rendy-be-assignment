/** Stand-in for the old `../legacy/env`. Tests change fields directly. */
export const env: { PLATFORM_FEE_PERCENT: number; PAYOUT_WITHHOLDING_DAYS: number; WEBHOOK_SECRET: string | undefined } = {
  PLATFORM_FEE_PERCENT: 10,
  PAYOUT_WITHHOLDING_DAYS: 7,
  WEBHOOK_SECRET: 'whsec_test',
};

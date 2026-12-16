/**
 * Where a refund came from. Every refund the app creates is tagged when it is sent: `refundRenter` with
 * `lendlotRequestedBy`, a settlement with `lendlotSettlementId`. A refund with neither was made somewhere else, in
 * practice the provider dashboard, and ops has to know about it.
 */
export function isOutsideRefund(metadata: Record<string, string> | null | undefined): boolean {
  return !metadata?.lendlotSettlementId && !metadata?.lendlotRequestedBy;
}

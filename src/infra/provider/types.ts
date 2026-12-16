import type { Satang } from '../../shared/money';

/** Statuses as the provider reports them. The provider may add new ones at any time. */
export type IntentStatus =
  | 'requires_payment_method'
  | 'requires_confirmation'
  | 'requires_action'
  | 'processing'
  | 'requires_capture'
  | 'succeeded'
  | 'canceled';

export type PaymentIntent = {
  id: string;
  object: 'payment_intent';
  amount: Satang;
  /** Captured so far. For a manual-capture hold this is 0 until capture. */
  amountReceived: Satang;
  captureMethod: 'automatic' | 'manual';
  status: IntentStatus | (string & {});
  applicationFeeAmount: Satang | null;
  metadata: Record<string, string>;
  /** Whole seconds. */
  created: number;
};

export type RefundStatus = 'pending' | 'succeeded' | 'failed' | 'canceled';

export type Refund = {
  id: string;
  object: 'refund';
  paymentIntentId: string;
  amount: Satang;
  status: RefundStatus | (string & {});
  metadata: Record<string, string>;
  /** Whole seconds. */
  created: number;
};

/** A webhook event. `created` is in whole seconds, so events of the same second cannot be ordered by time. */
export type ProviderEvent = {
  id: string;
  type: string;
  created: number;
  data: { object: PaymentIntent | Refund };
};

/**
 * Excerpt from the first version of the payment webhook endpoint and the lender wallet, before the rewrite in src/.
 * Trimmed to the parts that matter for the review; imports point at modules that no longer exist and this file is not
 * compiled or run. Amounts from the provider are in satang; the old database stored baht as decimals.
 */
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { db, TransactionStatus, TransactionType } from '../legacy/db';
import { logger } from '../legacy/logger';
import { env } from '../legacy/env';

type WebhookEvent = {
  type: string;
  data: {
    providerTransactionId: string;
    status?: string;
    amount?: number;
    reason?: string;
    metadata?: Record<string, unknown>;
  };
};

// ---------------------------------------------------------------------------------------------------------------
// Fees
// ---------------------------------------------------------------------------------------------------------------

/** Platform fee in baht for a rental total in baht. */
export function platformFeeBaht(totalBaht: number): number {
  const rate = env.PLATFORM_FEE_PERCENT / 100;
  return Math.round(totalBaht * rate * 100) / 100;
}

// ---------------------------------------------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------------------------------------------

async function applyPaymentSuccess(tx: { id: string; bookingId: string; amount: number; lenderId: string }) {
  await db.transaction.update({ where: { id: tx.id }, data: { status: TransactionStatus.SUCCESS, completedAt: new Date() } });
  const fee = platformFeeBaht(tx.amount);
  await db.transaction.create({
    data: { type: TransactionType.PAYOUT, status: TransactionStatus.SUCCESS, bookingId: tx.bookingId, amount: tx.amount - fee, accountUserId: tx.lenderId },
  });
  await WalletService.recalculateWalletBalance(tx.lenderId);
}

async function applyPaymentFailed(tx: { id: string }, reason: string) {
  await db.transaction.update({ where: { id: tx.id }, data: { status: TransactionStatus.FAILED, failureReason: reason } });
}

/** Processes a normalised webhook event and updates the transaction status. */
async function processWebhookEvent(event: WebhookEvent): Promise<void> {
  const transaction = await db.transaction.findFirst({ where: { providerTxId: event.data.providerTransactionId } });
  if (!transaction) {
    logger.warn(`[Webhook] Transaction not found: ${event.data.providerTransactionId}`);
    return;
  }

  // Already processed (idempotency)
  if (transaction.status === TransactionStatus.SUCCESS || transaction.status === TransactionStatus.FAILED) {
    return;
  }

  if (event.type.includes('succeeded') || event.type.includes('success')) {
    await applyPaymentSuccess(transaction);
  } else if (event.type.includes('failed') || event.type.includes('decline')) {
    await applyPaymentFailed(transaction, event.data.reason || 'Payment declined');
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------------------

function verifySignature(payload: string, signature: string, secret: string): boolean {
  try {
    const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64');
    return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  } catch (error) {
    logger.error('[Webhook] signature verification failed:', error);
    return false;
  }
}

export async function registerWebhookRoutes(app: FastifyInstance) {
  app.post('/webhooks/payments', async (request, reply) => {
    try {
      const raw = (request as unknown as { rawBody: string }).rawBody;
      const signature = String(request.headers['x-provider-signature'] ?? '');
      if (env.WEBHOOK_SECRET && !verifySignature(raw, signature, env.WEBHOOK_SECRET)) {
        return reply.status(400).send({ error: 'bad signature' });
      }
      const event = request.body as { id: string; type: string; account?: string; data: { object: any } };

      // ── Payouts to the lender's bank ────────────────────────────────────────────────
      if (event.type === 'payout.paid' || event.type === 'payout.failed') {
        const po = event.data.object;
        try {
          const account = await db.paymentAccount.findFirst({ where: { providerAccountId: event.account }, include: { wallet: true } });
          if (!account || !account.wallet) {
            logger.warn(`[Webhook] No wallet for account ${event.account}; skipping payout record`);
            return reply.status(200).send({ received: true });
          }
          const amountDecimal = po.amount / 100; // provider amount is in the smallest unit
          await WalletService.recordWebhookWithdrawal({
            userId: account.userId,
            walletId: account.wallet.id,
            amount: amountDecimal,
            providerPayoutId: po.id,
            status: event.type === 'payout.paid' ? 'COMPLETED' : 'FAILED',
            completedAt: po.arrival_date ? new Date(po.arrival_date * 1000) : new Date(),
          });
        } catch (payoutErr) {
          logger.error('[Webhook] Failed to process payout event:', payoutErr);
          // Return 200 so the provider does not retry (we log instead)
        }
        return reply.status(200).send({ received: true });
      }

      // ── Refunds made from the provider dashboard ────────────────────────────────────
      if (event.type === 'charge.refunded') {
        try {
          const charge = event.data.object;
          const tx = await db.transaction.findFirst({ where: { providerTxId: charge.payment_intent } });
          if (tx) {
            await db.transaction.create({
              data: { type: TransactionType.REFUND, status: TransactionStatus.SUCCESS, bookingId: tx.bookingId, amount: charge.amount_refunded / 100, metadata: { lenderId: tx.lenderId } },
            });
            await WalletService.recalculateWalletBalance(tx.lenderId);
          }
        } catch (e) {
          logger.error('[Webhook] charge.refunded handling failed:', e);
        }
        return reply.status(200).send({ received: true });
      }

      // ── Payments ────────────────────────────────────────────────────────────────────
      const obj = event.data.object;
      const webhookEvent: WebhookEvent = {
        type: event.type === 'charge.succeeded' ? 'payment_intent.succeeded' : event.type,
        data: {
          providerTransactionId: obj.object === 'charge' ? obj.payment_intent : obj.id,
          status: obj.status,
          amount: typeof obj.amount === 'number' ? obj.amount / 100 : undefined,
          reason: obj.last_payment_error?.message,
          metadata: obj.metadata,
        },
      };
      await processWebhookEvent(webhookEvent);
      return reply.status(200).send({ received: true });
    } catch (error) {
      logger.error('[Webhook] webhook error:', error instanceof Error ? error.message : error);
      return reply.status(200).send({ received: true });
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Wallet (was src/shared/wallet.service.ts)
// ---------------------------------------------------------------------------------------------------------------

export class WalletService {
  /** Recomputes the lender's wallet from their transactions. Called after every money event. */
  static async recalculateWalletBalance(userId: string) {
    const wallet = await db.wallet.findUnique({ where: { userId } });
    if (!wallet) throw new Error(`Wallet not found for user ${userId}`);

    const payouts = await db.transaction.findMany({ where: { accountUserId: userId, type: TransactionType.PAYOUT, status: TransactionStatus.SUCCESS } });
    const payoutSum = payouts.reduce((sum, t) => sum + Number(t.amount), 0);
    const refunds = await db.transaction.findMany({ where: { type: TransactionType.REFUND, status: TransactionStatus.SUCCESS, metadata: { path: ['lenderId'], equals: userId } } });
    const refundDebit = refunds.reduce((sum, t) => sum + Number(t.amount), 0);
    const totalEarnings = Math.max(0, payoutSum - refundDebit);

    const withdrawn = await db.payoutRequest.findMany({ where: { userId, status: 'COMPLETED' } });
    const withdrawnAmount = withdrawn.reduce((sum, p) => sum + Number(p.amount), 0);

    const threshold = new Date();
    threshold.setDate(threshold.getDate() - env.PAYOUT_WITHHOLDING_DAYS);
    const pendingBalance = payouts.filter((t) => t.createdAt > threshold).reduce((sum, t) => sum + Number(t.amount), 0);

    const availableBalance = totalEarnings - withdrawnAmount - pendingBalance - Number(wallet.frozenBalance);

    return db.wallet.update({
      where: { id: wallet.id },
      data: {
        totalEarnings,
        availableBalance: Math.max(0, availableBalance), // never show a negative balance
        pendingBalance,
        withdrawnAmount,
      },
    });
  }

  /** Records a withdrawal reported by a payout webhook. Returns null if already recorded. */
  static async recordWebhookWithdrawal(input: {
    userId: string;
    walletId: string;
    amount: number;
    providerPayoutId: string;
    status: 'COMPLETED' | 'FAILED';
    completedAt?: Date;
  }) {
    const existing = await db.payoutRequest.findFirst({ where: { providerTxId: input.providerPayoutId } });
    if (existing) {
      return null;
    }

    const record = await db.payoutRequest.create({
      data: {
        userId: input.userId,
        walletId: input.walletId,
        amount: input.amount,
        status: input.status,
        providerTxId: input.providerPayoutId,
        requestedAt: new Date(),
        completedAt: input.completedAt,
      },
    });

    if (input.status === 'COMPLETED') {
      const wallet = await db.wallet.findUnique({ where: { id: input.walletId } });
      await db.wallet.update({
        where: { id: input.walletId },
        data: {
          availableBalance: Math.max(0, Number(wallet!.availableBalance) - input.amount),
          withdrawnAmount: Number(wallet!.withdrawnAmount) + input.amount,
        },
      });
    }
    return record;
  }
}

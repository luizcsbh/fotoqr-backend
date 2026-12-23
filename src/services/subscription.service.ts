import { and, asc, desc, eq, inArray, isNotNull, isNull, or, gt, sql } from 'drizzle-orm';
import { db } from '../config/database.js';
import { planPayments, subscriptions } from '../models/schema.js';
import { paymentGateway } from './paymentGateway.service.js';
import { AccountContext, planService, PlanServiceError } from './plan.service.js';

/**
 * What the customer sees about the subscription:
 * - canceling: canceled, but the term already paid for (or the trial) is still running
 * - past_due: the paid term ended without a new payment; expired: the trial ended
 */
export type SubscriptionState = 'free' | 'active' | 'trialing' | 'canceling' | 'canceled' | 'past_due' | 'expired';

const MAX_REASON_LENGTH = 500;

async function load(userId: number) {
  const ctx = await planService.getAccountContextForUser(userId);
  if (!['owner', 'admin'].includes(ctx.organization.memberRole)) {
    throw new PlanServiceError('Só o proprietário e os administradores da conta podem ver a assinatura.', 403, 'FORBIDDEN');
  }
  const [row] = await db.select().from(subscriptions).where(eq(subscriptions.organizationId, ctx.organization.id)).limit(1);
  const plan = await planService.getPlanBySlug(ctx.subscription.planSlug);
  return { ctx, row, plan, isOwner: ctx.organization.memberRole === 'owner' };
}

function stateOf(ctx: AccountContext, row: typeof subscriptions.$inferSelect, isFree: boolean): SubscriptionState {
  if (isFree) return 'free';
  if (ctx.subscription.status === 'canceled') return 'canceled';
  if (ctx.subscription.status === 'past_due') return row.status === 'trialing' ? 'expired' : 'past_due';
  if (row.canceledAt) return 'canceling';
  return ctx.subscription.status === 'trialing' ? 'trialing' : 'active';
}

export const subscriptionService = {
  async get(userId: number) {
    const { ctx, row, plan, isOwner } = await load(userId);
    const isFree = plan.slug === 'personal_free';
    const state = stateOf(ctx, row, isFree);

    const paid = and(eq(planPayments.organizationId, ctx.organization.id), eq(planPayments.status, 'paid'), isNotNull(planPayments.paidAt));
    const [firstPayment] = await db.select({ paidAt: planPayments.paidAt }).from(planPayments).where(paid).orderBy(asc(planPayments.paidAt)).limit(1);
    const [lastPayment] = await db.select().from(planPayments).where(paid).orderBy(desc(planPayments.paidAt)).limit(1);

    const isRunning = state === 'active' || state === 'trialing';
    return {
      id: row.id,
      state,
      plan: {
        slug: plan.slug,
        name: plan.name,
        description: plan.description,
        priceCents: plan.priceCents,
        billingInterval: plan.billingInterval,
      },
      // Granted plans have no payment: the start of the subscription is the only date there is
      subscriberSince: isFree ? null : (firstPayment?.paidAt ?? row.currentPeriodStart),
      currentPeriodStart: row.currentPeriodStart,
      currentPeriodEnd: row.currentPeriodEnd,
      canceledAt: row.canceledAt,
      lastPayment: lastPayment
        ? {
            method: lastPayment.method,
            cardLast4: lastPayment.cardLast4,
            customerName: lastPayment.customerName,
            paidAt: lastPayment.paidAt,
            amountCents: lastPayment.amountCents,
          }
        : null,
      actions: {
        // Paying is only offered when there is something to charge and someone to charge it
        pay:
          isOwner &&
          paymentGateway.get() !== null &&
          plan.priceCents > 0 &&
          (ctx.subscription.renewable || ['trialing', 'canceled', 'past_due', 'expired'].includes(state)),
        change: isOwner,
        cancel: isOwner && isRunning,
        resume: isOwner && state === 'canceling',
      },
    };
  },

  /**
   * Cancels the customer's own subscription. Whatever was already paid for (or the trial) stays valid
   * until its end; a plan without an end stops at once. Asking again changes nothing.
   */
  async cancel(userId: number, reason: unknown): Promise<{ changed: boolean; planName: string; accessUntil: Date }> {
    const { ctx, row, plan, isOwner } = await load(userId);
    if (!isOwner) throw new PlanServiceError('Só o proprietário da conta pode cancelar a assinatura.', 403, 'FORBIDDEN');
    if (reason !== undefined && reason !== null && (typeof reason !== 'string' || reason.trim().length > MAX_REASON_LENGTH)) {
      throw new PlanServiceError(`O motivo pode ter até ${MAX_REASON_LENGTH} caracteres.`, 400, 'INVALID_REASON');
    }
    const state = stateOf(ctx, row, plan.slug === 'personal_free');
    const now = new Date();
    if (state === 'canceling') return { changed: false, planName: plan.name, accessUntil: row.currentPeriodEnd! };
    if (state !== 'active' && state !== 'trialing') {
      throw new PlanServiceError('Não há assinatura ativa para cancelar.', 409, 'NOTHING_TO_CANCEL');
    }

    const changes = {
      canceledAt: now,
      cancelReason: (typeof reason === 'string' && reason.trim()) || null,
      updatedAt: now,
      ...(row.currentPeriodEnd === null && { status: 'canceled', currentPeriodEnd: now }),
    };
    const updated = await db.transaction(async (tx) => {
      const rows = await tx
        .update(subscriptions)
        .set(changes)
        // Only if nothing changed in between: a payment confirmed meanwhile wins
        .where(and(eq(subscriptions.id, row.id), isNull(subscriptions.canceledAt), sql`date_trunc('milliseconds', ${subscriptions.updatedAt}) = ${row.updatedAt.toISOString()}`))
        .returning({ id: subscriptions.id });
      if (rows.length === 0) return false;
      // An open charge would bring the subscription back if it were paid later
      await tx
        .update(planPayments)
        .set({ status: 'canceled', updatedAt: now })
        .where(and(eq(planPayments.organizationId, ctx.organization.id), eq(planPayments.status, 'pending')));
      return true;
    });
    if (!updated) throw new PlanServiceError('A assinatura mudou enquanto você cancelava. Confira e tente de novo.', 409, 'SUBSCRIPTION_CHANGED');
    return { changed: true, planName: plan.name, accessUntil: row.currentPeriodEnd ?? now };
  },

  /** Undoes the cancellation while the term is still running. */
  async resume(userId: number): Promise<{ planName: string }> {
    const { row, plan, isOwner } = await load(userId);
    if (!isOwner) throw new PlanServiceError('Só o proprietário da conta pode retomar a assinatura.', 403, 'FORBIDDEN');
    const [resumed] = await db
      .update(subscriptions)
      .set({ canceledAt: null, cancelReason: null, updatedAt: new Date() })
      .where(
        and(
          eq(subscriptions.id, row.id),
          isNotNull(subscriptions.canceledAt),
          inArray(subscriptions.status, ['active', 'trialing']),
          or(isNull(subscriptions.currentPeriodEnd), gt(subscriptions.currentPeriodEnd, new Date()))
        )
      )
      .returning({ id: subscriptions.id });
    if (!resumed) throw new PlanServiceError('Não há cancelamento para desfazer.', 409, 'NOTHING_TO_RESUME');
    return { planName: plan.name };
  },
};

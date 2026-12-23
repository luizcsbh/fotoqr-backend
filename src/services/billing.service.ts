import { and, desc, eq, isNotNull, lt, or, sql } from 'drizzle-orm';
import { db } from '../config/database.js';
import { Plan, PlanPayment, planPayments } from '../models/schema.js';
import { isValidTaxDocument, normalizeTaxDocument } from '../utils/taxDocument.js';
import { isUniqueViolation } from '../utils/dbErrors.js';
import { logger } from '../utils/logger.js';
import { recordAudit } from './audit.service.js';
import { GatewayCharge, paymentGateway, PaymentMethod } from './paymentGateway.service.js';
import { AccountContext, planService, PlanServiceError } from './plan.service.js';

export interface CheckoutInput {
  planSlug?: unknown;
  method?: unknown;
  cardToken?: unknown;
  customerName?: unknown;
  customerDocument?: unknown;
  acceptPolicy?: unknown;
}

/** After this, a charge without an answer from the gateway is considered lost. */
const SENDING_TIMEOUT_MS = 2 * 60 * 1000;

async function requireBillingAccount(userId: number, ownerOnly: boolean): Promise<AccountContext> {
  const ctx = await planService.getAccountContextForUser(userId);
  const allowed = ownerOnly ? ['owner'] : ['owner', 'admin'];
  if (!allowed.includes(ctx.organization.memberRole)) {
    throw new PlanServiceError('Você não tem permissão para acessar as cobranças desta conta.', 403, 'FORBIDDEN');
  }
  return ctx;
}

/** Changes the status only if it is still `from`. Null when another request changed it first. */
async function transition(
  paymentId: number,
  from: string,
  changes: Partial<PlanPayment> & { status: string }
): Promise<PlanPayment | null> {
  const [updated] = await db
    .update(planPayments)
    .set({ ...changes, updatedAt: new Date() })
    .where(and(eq(planPayments.id, paymentId), eq(planPayments.status, from)))
    .returning();
  return updated ?? null;
}

async function reload(paymentId: number): Promise<PlanPayment> {
  const [payment] = await db.select().from(planPayments).where(eq(planPayments.id, paymentId)).limit(1);
  return payment;
}

/** Throws when the plan policy blocks the change, or when its effects were not accepted. */
async function assertPlanChangeAllowed(
  userId: number,
  ctx: AccountContext,
  planSlug: string,
  acceptPolicy: boolean
): Promise<void> {
  const preview = await planService.previewPlanMigration(userId, planSlug);
  // Paying for the plan in use subscribes to it during the trial, and renews it when the term is ending
  if (preview.direction === 'same' && ctx.subscription.status !== 'trialing' && !ctx.subscription.renewable) {
    throw new PlanServiceError('Este já é o plano em uso.', 409, 'PLAN_ALREADY_ACTIVE');
  }
  if (!preview.allowed) {
    throw new PlanServiceError(preview.blockers[0].message, 409, preview.blockers[0].code);
  }
  if (preview.warnings.length > 0 && !acceptPolicy) {
    throw new PlanServiceError(preview.warnings[0].message, 409, 'MIGRATION_CONFIRMATION_REQUIRED');
  }
}

/**
 * Payment confirmed: activates the plan for one term, if the gateway received exactly what was charged.
 * Safe to call again for a payment already settled.
 */
async function settle(payment: PlanPayment, paidAmountCents: number): Promise<PlanPayment> {
  if (paidAmountCents !== payment.amountCents) {
    const failureReason = 'O valor recebido é diferente do cobrado. Fale com a equipe FotoQR.';
    const refused = await transition(payment.id, 'pending', { status: 'failed', failureReason });
    if (!refused) return reload(payment.id);
    logger.error(`Pagamento ${payment.id}: cobrados ${payment.amountCents} centavos, recebidos ${paidAmountCents}. Plano não ativado.`);
    await recordAudit({
      actor: { id: payment.userId },
      action: 'PLAN_PAYMENT_MISMATCH',
      entityType: 'plan_payment',
      entityId: payment.id,
      description: `Pagamento com valor diferente do cobrado: plano ${payment.planSlug} não ativado`,
      metadata: { chargedCents: payment.amountCents, receivedCents: paidAmountCents, gatewayId: payment.gatewayId },
    });
    return refused;
  }
  const paid = await transition(payment.id, 'pending', { status: 'paid', paidAt: new Date() });
  if (!paid) return reload(payment.id);
  try {
    await planService.selectPlanForUser(paid.userId, paid.planSlug, undefined, true, true);
  } catch (error) {
    // Back to pending, so that the next status check tries again
    await transition(paid.id, 'paid', { status: 'pending', paidAt: null });
    logger.error(`Pagamento ${paid.id} confirmado, mas o plano ${paid.planSlug} não foi ativado:`, error);
    throw error;
  }
  return paid;
}

/** Asks the gateway about a payment that is still open and applies the answer. */
async function syncWithGateway(payment: PlanPayment): Promise<PlanPayment> {
  const gateway = paymentGateway.get();
  if (!gateway || payment.status !== 'pending' || !payment.gatewayId) return payment;
  const { status, paidAmountCents } = await gateway.getCharge(payment.gatewayId);
  if (status === 'pending') return payment;
  if (status === 'paid') return settle(payment, paidAmountCents);
  const failureReason = status === 'expired' ? 'Prazo de pagamento encerrado.' : 'Pagamento recusado.';
  return (await transition(payment.id, 'pending', { status, failureReason })) ?? reload(payment.id);
}

export const billingService = {
  getConfig() {
    const gateway = paymentGateway.get();
    return { methods: gateway?.methods ?? [], testCards: gateway?.testCards ?? [] };
  },

  /** A customer only gets a paid plan through a confirmed payment. With no gateway, an administrator grants it. */
  async assertPlanDoesNotRequirePayment(planSlug: string): Promise<void> {
    const plan = await planService.getPlanBySlug(planSlug);
    if (plan.priceCents <= 0) return;
    throw new PlanServiceError(
      paymentGateway.get()
        ? 'Este plano exige pagamento para ser ativado.'
        : 'A contratação deste plano pelo site ainda não está disponível.',
      402,
      'PAYMENT_REQUIRED'
    );
  },

  async checkout(userId: number, input: CheckoutInput): Promise<PlanPayment> {
    const ctx = await requireBillingAccount(userId, true);
    const gateway = paymentGateway.get();
    if (!gateway) {
      throw new PlanServiceError('O pagamento online não está disponível.', 503, 'PAYMENT_UNAVAILABLE');
    }

    const method = input.method as PaymentMethod;
    if (!gateway.methods.includes(method)) {
      throw new PlanServiceError('Forma de pagamento inválida.', 400, 'INVALID_PAYMENT_METHOD');
    }
    const cardToken = method === 'card' && typeof input.cardToken === 'string' ? input.cardToken : undefined;
    if (method === 'card' && !cardToken) {
      throw new PlanServiceError('Informe os dados do cartão.', 400, 'CARD_REQUIRED');
    }
    const customerName = typeof input.customerName === 'string' ? input.customerName.trim() : '';
    if (customerName.length < 2 || customerName.length > 255) {
      throw new PlanServiceError('Informe o nome do pagador (2 a 255 caracteres).', 400, 'INVALID_CUSTOMER_NAME');
    }
    const customerDocument =
      typeof input.customerDocument === 'string' ? normalizeTaxDocument(input.customerDocument) : '';
    if (!isValidTaxDocument(customerDocument)) {
      throw new PlanServiceError('Informe um CPF ou CNPJ válido.', 400, 'INVALID_DOCUMENT');
    }

    const plan: Plan = await planService.getPlanBySlug(typeof input.planSlug === 'string' ? input.planSlug : '');
    // Policy first: Enterprise has no price either, and its message says how to hire it
    await assertPlanChangeAllowed(userId, ctx, plan.slug, input.acceptPolicy === true);
    if (plan.priceCents <= 0) {
      throw new PlanServiceError('Este plano não exige pagamento.', 400, 'PLAN_IS_FREE');
    }

    // A new checkout replaces the one left open, but never one still being sent to the gateway: with a
    // double click, the second request would drop a charge that is about to be paid
    await db
      .update(planPayments)
      .set({ status: 'canceled', updatedAt: new Date() })
      .where(
        and(
          eq(planPayments.organizationId, ctx.organization.id),
          eq(planPayments.status, 'pending'),
          or(isNotNull(planPayments.gatewayId), lt(planPayments.createdAt, new Date(Date.now() - SENDING_TIMEOUT_MS)))
        )
      );

    const [created] = await db
      .insert(planPayments)
      .values({
        organizationId: ctx.organization.id,
        userId,
        planSlug: plan.slug,
        planName: plan.name,
        amountCents: plan.priceCents,
        method,
        customerName,
        customerDocument,
      })
      .returning()
      .catch((error: unknown) => {
        // Only one open charge per account (plan_payments_one_pending_idx)
        if (isUniqueViolation(error)) {
          throw new PlanServiceError('Já existe um pagamento em andamento. Aguarde alguns instantes.', 409, 'PAYMENT_IN_PROGRESS');
        }
        throw error;
      });

    let charge: GatewayCharge;
    try {
      charge = await gateway.createCharge({ method, amountCents: plan.priceCents, cardToken });
    } catch (error) {
      logger.error(`Falha no gateway ao criar a cobrança do pagamento ${created.id}:`, error);
      const failureReason = 'Não foi possível processar o pagamento. Tente de novo em instantes.';
      await transition(created.id, 'pending', { status: 'failed', failureReason });
      throw new PlanServiceError(failureReason, 502, 'GATEWAY_ERROR');
    }

    const [payment] = await db
      .update(planPayments)
      .set({
        gatewayId: charge.gatewayId,
        paymentCode: charge.paymentCode,
        cardLast4: charge.cardLast4,
        expiresAt: charge.expiresAt,
        updatedAt: new Date(),
      })
      .where(eq(planPayments.id, created.id))
      .returning();
    if (charge.status === 'paid') return settle(payment, charge.paidAmountCents);
    if (charge.status === 'failed') {
      const failureReason = charge.failureReason ?? 'Pagamento recusado.';
      return (await transition(payment.id, 'pending', { status: 'failed', failureReason })) ?? reload(payment.id);
    }
    return payment;
  },

  async listPayments(userId: number, page = 1, limit = 10): Promise<{ items: PlanPayment[]; total: number; page: number; totalPages: number }> {
    const ctx = await requireBillingAccount(userId, false);
    const payments = await db
      .select()
      .from(planPayments)
      .where(eq(planPayments.organizationId, ctx.organization.id))
      .orderBy(desc(planPayments.id))
      .limit(limit)
      .offset((page - 1) * limit);
    const [{ total }] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(planPayments)
      .where(eq(planPayments.organizationId, ctx.organization.id));
    // One payment that cannot be settled must not hide the others
    const items = await Promise.all(payments.map((payment) => syncWithGateway(payment).catch(() => payment)));
    return { items, total, page, totalPages: Math.max(1, Math.ceil(total / limit)) };
  },

  async getPayment(userId: number, paymentId: number): Promise<PlanPayment> {
    const ctx = await requireBillingAccount(userId, false);
    const [payment] = await db
      .select()
      .from(planPayments)
      .where(and(eq(planPayments.id, paymentId), eq(planPayments.organizationId, ctx.organization.id)))
      .limit(1);
    if (!payment) throw new PlanServiceError('Pagamento não encontrado.', 404, 'PAYMENT_NOT_FOUND');
    // While the gateway does not answer, the payment stays as it is and the next check tries again
    return syncWithGateway(payment).catch((error: unknown) => {
      logger.error(`Não foi possível consultar o pagamento ${payment.id} no gateway:`, error);
      return payment;
    });
  },

  /** What the browser gets: no internal fields. */
  toResponse(payment: PlanPayment) {
    return {
      id: payment.id,
      planSlug: payment.planSlug,
      planName: payment.planName,
      amountCents: payment.amountCents,
      method: payment.method,
      status: payment.status,
      failureReason: payment.failureReason,
      paymentCode: payment.paymentCode,
      cardLast4: payment.cardLast4,
      expiresAt: payment.expiresAt,
      createdAt: payment.createdAt,
      hasInvoice: payment.status === 'paid',
    };
  },
};

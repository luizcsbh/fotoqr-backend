import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../config/database.js';
import { env } from '../config/env.js';
import {
  Plan,
  SimulatedInvoice,
  SimulatedPayment,
  simulatedInvoices,
  simulatedPayments,
} from '../models/schema.js';
import { formatTaxDocument, isValidTaxDocument, normalizeTaxDocument } from '../utils/taxDocument.js';
import { AccountContext, planService, PlanServiceError } from './plan.service.js';
import { PAYMENT_METHODS, PaymentMethod, paymentSimulator, SIMULATED_CARDS } from './paymentSimulator.service.js';
import { invoiceSimulator, SIMULATED_ISS_RATE_BPS } from './invoiceSimulator.service.js';

export interface CheckoutInput {
  planSlug?: unknown;
  method?: unknown;
  cardToken?: unknown;
  customerName?: unknown;
  customerDocument?: unknown;
  rejectInvoice?: unknown;
  acceptPolicy?: unknown;
}

export interface PaymentWithInvoice {
  payment: SimulatedPayment;
  invoice: SimulatedInvoice | null;
}

type PendingOutcome = 'paid' | 'failed' | 'expired';

async function requireBillingAccount(userId: number, ownerOnly: boolean): Promise<AccountContext> {
  const ctx = await planService.getAccountContextForUser(userId);
  const allowed = ownerOnly ? ['owner'] : ['owner', 'admin'];
  if (!allowed.includes(ctx.organization.memberRole)) {
    throw new PlanServiceError('Você não tem permissão para acessar as cobranças desta conta.', 403, 'FORBIDDEN');
  }
  return ctx;
}

async function findPayment(organizationId: number, paymentId: number): Promise<SimulatedPayment> {
  const [payment] = await db
    .select()
    .from(simulatedPayments)
    .where(and(eq(simulatedPayments.id, paymentId), eq(simulatedPayments.organizationId, organizationId)))
    .limit(1);
  if (!payment) throw new PlanServiceError('Pagamento não encontrado.', 404, 'PAYMENT_NOT_FOUND');
  return payment;
}

/** Changes the status only if nobody else changed it first, so a charge is never settled twice. */
async function transition(
  payment: SimulatedPayment,
  from: string,
  changes: Partial<SimulatedPayment> & { status: string }
): Promise<SimulatedPayment> {
  const [updated] = await db
    .update(simulatedPayments)
    .set({ ...changes, updatedAt: new Date() })
    .where(and(eq(simulatedPayments.id, payment.id), eq(simulatedPayments.status, from)))
    .returning();
  if (!updated) {
    throw new PlanServiceError('Este pagamento já foi processado.', 409, 'PAYMENT_ALREADY_PROCESSED');
  }
  return updated;
}

/** Throws when the plan policy blocks the change, or when its effects were not accepted. */
async function assertPlanChangeAllowed(
  userId: number,
  ctx: AccountContext,
  planSlug: string,
  acceptPolicy: boolean
): Promise<void> {
  const preview = await planService.previewPlanMigration(userId, planSlug);
  // During the trial, paying for the current plan is how the customer subscribes to it
  if (preview.direction === 'same' && ctx.subscription.status !== 'trialing') {
    throw new PlanServiceError('Este já é o plano em uso.', 409, 'PLAN_ALREADY_ACTIVE');
  }
  if (!preview.allowed) {
    throw new PlanServiceError(preview.blockers[0].message, 409, preview.blockers[0].code);
  }
  if (preview.warnings.length > 0 && !acceptPolicy) {
    throw new PlanServiceError(preview.warnings[0].message, 409, 'MIGRATION_CONFIRMATION_REQUIRED');
  }
}

/** Payment approved: activates the plan and issues the invoice. */
async function settle(payment: SimulatedPayment, userId: number): Promise<PaymentWithInvoice> {
  const paid = await transition(payment, 'pending', { status: 'paid', paidAt: new Date() });
  try {
    await planService.selectPlanForUser(userId, payment.planSlug, undefined, true);
  } catch (error) {
    await transition(paid, 'paid', { status: 'pending', paidAt: null });
    throw error;
  }

  const [invoice] = await db
    .insert(simulatedInvoices)
    .values({
      paymentId: paid.id,
      organizationId: paid.organizationId,
      customerName: paid.customerName,
      customerDocument: paid.customerDocument,
      description: `Assinatura mensal do plano ${paid.planName}`,
      amountCents: paid.amountCents,
      issRateBps: SIMULATED_ISS_RATE_BPS,
      issAmountCents: invoiceSimulator.calculateIss(paid.amountCents),
      ...invoiceSimulator.issue(paid.rejectInvoice),
    })
    .returning();
  return { payment: paid, invoice };
}

export const billingService = {
  isSimulatorEnabled(): boolean {
    return env.PAYMENT_SIMULATOR_ENABLED;
  },

  getConfig() {
    const enabled = this.isSimulatorEnabled();
    return {
      simulatorEnabled: enabled,
      cards: enabled ? SIMULATED_CARDS.map(({ token, label, number }) => ({ token, label, number })) : [],
    };
  },

  /** With the simulator on, a paid plan can only be activated by a payment. */
  async assertPlanDoesNotRequirePayment(planSlug: string): Promise<void> {
    if (!this.isSimulatorEnabled()) return;
    const plan = await planService.getPlanBySlug(planSlug);
    if (plan.priceCents > 0) {
      throw new PlanServiceError('Este plano exige pagamento para ser ativado.', 402, 'PAYMENT_REQUIRED');
    }
  },

  async checkout(userId: number, input: CheckoutInput): Promise<PaymentWithInvoice> {
    const ctx = await requireBillingAccount(userId, true);

    const method = input.method as PaymentMethod;
    if (!PAYMENT_METHODS.includes(method)) {
      throw new PlanServiceError('Forma de pagamento inválida.', 400, 'INVALID_PAYMENT_METHOD');
    }
    const card = method === 'card' ? paymentSimulator.findCard(input.cardToken) : undefined;
    if (method === 'card' && !card) {
      throw new PlanServiceError('Escolha um dos cartões de teste.', 400, 'INVALID_TEST_CARD');
    }
    const customerName = typeof input.customerName === 'string' ? input.customerName.trim() : '';
    if (customerName.length < 2 || customerName.length > 255) {
      throw new PlanServiceError('Informe o nome do tomador (2 a 255 caracteres).', 400, 'INVALID_CUSTOMER_NAME');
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

    const charge = paymentSimulator.createCharge(method, card);
    const declined = charge.status === 'declined';

    // A new checkout replaces the one left open
    await db
      .update(simulatedPayments)
      .set({ status: 'canceled', updatedAt: new Date() })
      .where(
        and(eq(simulatedPayments.organizationId, ctx.organization.id), eq(simulatedPayments.status, 'pending'))
      );

    const [payment] = await db
      .insert(simulatedPayments)
      .values({
        organizationId: ctx.organization.id,
        gatewayId: charge.gatewayId,
        planSlug: plan.slug,
        planName: plan.name,
        amountCents: plan.priceCents,
        method,
        status: declined ? 'failed' : 'pending',
        failureReason: charge.failureReason,
        paymentCode: charge.paymentCode,
        cardLast4: charge.cardLast4,
        customerName,
        customerDocument,
        rejectInvoice: input.rejectInvoice === true,
        expiresAt: charge.expiresAt,
      })
      .returning();

    return charge.status === 'approved' ? settle(payment, userId) : { payment, invoice: null };
  },

  /** Stands in for the gateway webhook that reports what happened to a Pix or boleto. */
  async simulateOutcome(userId: number, paymentId: number, outcome: unknown): Promise<PaymentWithInvoice> {
    if (!['paid', 'failed', 'expired'].includes(outcome as string)) {
      throw new PlanServiceError('Resultado de simulação inválido.', 400, 'INVALID_OUTCOME');
    }
    const ctx = await requireBillingAccount(userId, true);
    const payment = await findPayment(ctx.organization.id, paymentId);
    if (payment.status !== 'pending') {
      throw new PlanServiceError('Este pagamento já foi processado.', 409, 'PAYMENT_ALREADY_PROCESSED');
    }

    const isPastDue = payment.expiresAt !== null && payment.expiresAt.getTime() < Date.now();
    const effective: PendingOutcome = isPastDue ? 'expired' : (outcome as PendingOutcome);
    if (effective !== 'paid') {
      const updated = await transition(payment, 'pending', {
        status: effective,
        failureReason: effective === 'expired' ? 'Prazo de pagamento encerrado.' : 'Pagamento recusado na simulação.',
      });
      return { payment: updated, invoice: null };
    }

    // The effects on the account were accepted at checkout, but it may have changed since then
    await assertPlanChangeAllowed(userId, ctx, payment.planSlug, true);
    return settle(payment, userId);
  },

  /** Refunds the payment and cancels its invoice. The active plan is left as it is. */
  async refund(userId: number, paymentId: number): Promise<PaymentWithInvoice> {
    const ctx = await requireBillingAccount(userId, true);
    const payment = await findPayment(ctx.organization.id, paymentId);
    if (payment.status !== 'paid') {
      throw new PlanServiceError('Só é possível estornar um pagamento aprovado.', 409, 'PAYMENT_NOT_REFUNDABLE');
    }
    const refunded = await transition(payment, 'paid', { status: 'refunded', refundedAt: new Date() });
    const [invoice] = await db
      .update(simulatedInvoices)
      .set({ status: 'canceled', canceledAt: new Date() })
      .where(eq(simulatedInvoices.paymentId, payment.id))
      .returning();
    return { payment: refunded, invoice: invoice ?? null };
  },

  async reissueInvoice(userId: number, invoiceId: number): Promise<SimulatedInvoice> {
    const ctx = await requireBillingAccount(userId, true);
    const [invoice] = await db
      .update(simulatedInvoices)
      .set(invoiceSimulator.issue(false))
      .where(
        and(
          eq(simulatedInvoices.id, invoiceId),
          eq(simulatedInvoices.organizationId, ctx.organization.id),
          eq(simulatedInvoices.status, 'rejected')
        )
      )
      .returning();
    if (!invoice) {
      throw new PlanServiceError('Só é possível reemitir uma nota rejeitada.', 409, 'INVOICE_NOT_REISSUABLE');
    }
    return invoice;
  },

  async listPayments(userId: number): Promise<PaymentWithInvoice[]> {
    const ctx = await requireBillingAccount(userId, false);
    const payments = await db
      .select()
      .from(simulatedPayments)
      .where(eq(simulatedPayments.organizationId, ctx.organization.id))
      .orderBy(desc(simulatedPayments.id))
      .limit(50);
    if (payments.length === 0) return [];
    const invoices = await db
      .select()
      .from(simulatedInvoices)
      .where(inArray(simulatedInvoices.paymentId, payments.map((p) => p.id)));
    const byPayment = new Map(invoices.map((invoice) => [invoice.paymentId, invoice]));
    return payments.map((payment) => ({ payment, invoice: byPayment.get(payment.id) ?? null }));
  },

  async getInvoice(userId: number, invoiceId: number): Promise<SimulatedInvoice> {
    const ctx = await requireBillingAccount(userId, false);
    const [invoice] = await db
      .select()
      .from(simulatedInvoices)
      .where(and(eq(simulatedInvoices.id, invoiceId), eq(simulatedInvoices.organizationId, ctx.organization.id)))
      .limit(1);
    if (!invoice) throw new PlanServiceError('Nota não encontrada.', 404, 'INVOICE_NOT_FOUND');
    return invoice;
  },

  /** What the browser gets: no internal fields. */
  toResponse({ payment, invoice }: PaymentWithInvoice) {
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
      invoice: invoice && {
        id: invoice.id,
        status: invoice.status,
        verificationCode: invoice.verificationCode,
        rejectionReason: invoice.rejectionReason,
        customerName: invoice.customerName,
        customerDocument: formatTaxDocument(invoice.customerDocument),
        issAmountCents: invoice.issAmountCents,
        issuedAt: invoice.issuedAt,
      },
    };
  },
};

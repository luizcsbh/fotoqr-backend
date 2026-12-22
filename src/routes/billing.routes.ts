import { Router, Request, Response, NextFunction } from 'express';
import { authenticateToken } from '../middleware/auth.js';
import { auditContext, recordAudit } from '../services/audit.service.js';
import { billingService } from '../services/billing.service.js';
import { paymentGateway } from '../services/paymentGateway.service.js';
import { PlanServiceError } from '../services/plan.service.js';
import { testInvoice } from '../services/testInvoice.service.js';

const router = Router();

function parseId(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) {
    throw new PlanServiceError('Identificador inválido.', 400, 'INVALID_ID');
  }
  return id;
}

/** GET /api/billing/config — payment methods and test cards (both empty while there is no gateway). */
router.get('/config', (_req: Request, res: Response) => {
  res.status(200).json({ success: true, data: billingService.getConfig() });
});

// Everything below only exists while there is a gateway (never in production)
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (paymentGateway.get()) return next();
  res.status(404).json({ success: false, code: 'PAYMENT_UNAVAILABLE', error: 'O pagamento online não está disponível.' });
});
router.use(authenticateToken);

router.get('/payments', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const payments = await billingService.listPayments(req.user!.id);
    res.status(200).json({ success: true, data: payments.map(billingService.toResponse) });
  } catch (error) {
    next(error);
  }
});

/** GET /api/billing/payments/:id — read by the payment page while it waits for the confirmation. */
router.get('/payments/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const payment = await billingService.getPayment(req.user!.id, parseId(req.params.id));
    res.status(200).json({ success: true, data: billingService.toResponse(payment) });
  } catch (error) {
    next(error);
  }
});

router.get('/payments/:id/invoice.:format(pdf|xml)', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const payment = await billingService.getPayment(req.user!.id, parseId(req.params.id));
    if (payment.status !== 'paid') {
      throw new PlanServiceError('A nota só existe depois do pagamento.', 409, 'INVOICE_NOT_AVAILABLE');
    }
    const isPdf = req.params.format === 'pdf';
    const content = isPdf ? await testInvoice.buildPdf(payment) : testInvoice.buildXml(payment);
    res.setHeader('Content-Type', isPdf ? 'application/pdf' : 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="nota-de-teste-${payment.id}.${req.params.format}"`);
    res.send(content);
  } catch (error) {
    next(error);
  }
});

router.post('/checkout', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const payment = await billingService.checkout(req.user!.id, req.body ?? {});
    await recordAudit({
      ...auditContext(req),
      action: 'PLAN_PAYMENT_CHECKOUT',
      entityType: 'plan_payment',
      entityId: payment.id,
      description: `Pagamento do plano ${payment.planSlug}: ${payment.status}`,
      metadata: {
        organizationId: payment.organizationId,
        method: payment.method,
        amountCents: payment.amountCents,
        status: payment.status,
      },
    });
    res.status(201).json({ success: true, data: billingService.toResponse(payment) });
  } catch (error) {
    next(error);
  }
});

export default router;

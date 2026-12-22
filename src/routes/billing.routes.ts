import { Router, Request, Response, NextFunction } from 'express';
import { authenticateToken } from '../middleware/auth.js';
import { auditContext, recordAudit } from '../services/audit.service.js';
import { billingService, PaymentWithInvoice } from '../services/billing.service.js';
import { invoiceSimulator } from '../services/invoiceSimulator.service.js';
import { PlanServiceError } from '../services/plan.service.js';

const router = Router();

function parseId(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) {
    throw new PlanServiceError('Identificador inválido.', 400, 'INVALID_ID');
  }
  return id;
}

async function auditPayment(req: Request, action: string, { payment, invoice }: PaymentWithInvoice): Promise<void> {
  await recordAudit({
    ...auditContext(req),
    action,
    entityType: 'simulated_payment',
    entityId: payment.id,
    description: `[Simulação] Pagamento do plano ${payment.planSlug}: ${payment.status}`,
    metadata: {
      organizationId: payment.organizationId,
      method: payment.method,
      amountCents: payment.amountCents,
      status: payment.status,
      invoiceStatus: invoice?.status ?? null,
    },
  });
}

/** GET /api/billing/config — tells the frontend whether plans go through the simulated checkout. */
router.get('/config', (_req: Request, res: Response) => {
  res.status(200).json({ success: true, data: billingService.getConfig() });
});

// Everything below only exists while the simulator is on (never in production)
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (billingService.isSimulatorEnabled()) return next();
  res.status(404).json({ success: false, code: 'SIMULATOR_DISABLED', error: 'Simulador de pagamentos desativado.' });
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

router.post('/checkout', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await billingService.checkout(req.user!.id, req.body ?? {});
    await auditPayment(req, 'SIMULATED_PAYMENT_CHECKOUT', result);
    res.status(201).json({ success: true, data: billingService.toResponse(result) });
  } catch (error) {
    next(error);
  }
});

router.post('/payments/:id/simulate', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await billingService.simulateOutcome(req.user!.id, parseId(req.params.id), req.body?.outcome);
    await auditPayment(req, 'SIMULATED_PAYMENT_UPDATE', result);
    res.status(200).json({ success: true, data: billingService.toResponse(result) });
  } catch (error) {
    next(error);
  }
});

router.post('/payments/:id/refund', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await billingService.refund(req.user!.id, parseId(req.params.id));
    await auditPayment(req, 'SIMULATED_PAYMENT_REFUND', result);
    res.status(200).json({ success: true, data: billingService.toResponse(result) });
  } catch (error) {
    next(error);
  }
});

router.post('/invoices/:id/reissue', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const invoice = await billingService.reissueInvoice(req.user!.id, parseId(req.params.id));
    res.status(200).json({ success: true, data: { id: invoice.id, status: invoice.status } });
  } catch (error) {
    next(error);
  }
});

router.get('/invoices/:id/:format(pdf|xml)', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const invoice = await billingService.getInvoice(req.user!.id, parseId(req.params.id));
    if (invoice.status === 'rejected') {
      throw new PlanServiceError('A nota foi rejeitada e não tem documento.', 409, 'INVOICE_REJECTED');
    }
    const isPdf = req.params.format === 'pdf';
    const content = isPdf ? await invoiceSimulator.buildPdf(invoice) : invoiceSimulator.buildXml(invoice);
    res.setHeader('Content-Type', isPdf ? 'application/pdf' : 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="nota-simulada-${invoice.id}.${req.params.format}"`);
    res.send(content);
  } catch (error) {
    next(error);
  }
});

export default router;

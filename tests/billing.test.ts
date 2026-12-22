import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { SimulatedInvoice } from '../src/models/schema.js';
import { generateJWT } from '../src/services/auth.service.js';
import { invoiceSimulator } from '../src/services/invoiceSimulator.service.js';
import { paymentSimulator, SIMULATED_CARDS } from '../src/services/paymentSimulator.service.js';
import { DEFAULT_PLANS, planService } from '../src/services/plan.service.js';
import { isValidTaxDocument, normalizeTaxDocument } from '../src/utils/taxDocument.js';

// No test here writes to the database: the suite may run against the real DATABASE_URL.
const USER = { id: 999931, email: 'cobranca-test@fotoqr.local', name: 'Ana Cobrança', role: 'user' };

const INVOICE: SimulatedInvoice = {
  id: 7,
  paymentId: 3,
  organizationId: 77,
  status: 'issued',
  verificationCode: 'SIM-ABCD1234',
  rejectionReason: null,
  customerName: 'Festa & <Cia>',
  customerDocument: '11222333000181',
  description: 'Assinatura mensal do plano Empresa Pro',
  amountCents: 9900,
  issRateBps: 500,
  issAmountCents: 495,
  issuedAt: new Date('2026-12-22T12:00:00Z'),
  canceledAt: null,
  createdAt: new Date('2026-12-22T12:00:00Z'),
};

describe('tax documents', () => {
  it('accepts valid CPF, CNPJ and alphanumeric CNPJ', () => {
    for (const value of ['529.982.247-25', '11.222.333/0001-81', '12.ABC.345/01DE-35', '12.abc.345/01de-35']) {
      expect(isValidTaxDocument(normalizeTaxDocument(value)), value).toBe(true);
    }
  });

  it('rejects wrong check digits, repeated digits and wrong lengths', () => {
    for (const value of ['529.982.247-26', '111.111.111-11', '11.222.333/0001-82', '123', '']) {
      expect(isValidTaxDocument(normalizeTaxDocument(value)), value).toBe(false);
    }
  });
});

describe('simulated gateway', () => {
  it('approves or declines according to the test card', () => {
    for (const card of SIMULATED_CARDS) {
      const charge = paymentSimulator.createCharge('card', card);
      expect(charge.status).toBe(card.declineReason ? 'declined' : 'approved');
      expect(charge.failureReason).toBe(card.declineReason);
    }
  });

  it('leaves Pix and boleto pending, with codes marked as simulated', () => {
    for (const method of ['pix', 'boleto'] as const) {
      const charge = paymentSimulator.createCharge(method);
      expect(charge.status).toBe('pending');
      expect(charge.paymentCode).toContain('SIMULADO');
      expect(charge.expiresAt!.getTime()).toBeGreaterThan(Date.now());
    }
  });
});

describe('simulated invoice', () => {
  it('rounds the ISS to cents', () => {
    expect(invoiceSimulator.calculateIss(3990)).toBe(200);
    expect(invoiceSimulator.calculateIss(9900)).toBe(495);
  });

  it('marks the XML as having no fiscal value and escapes customer data', () => {
    const xml = invoiceSimulator.buildXml(INVOICE);
    expect(xml).toContain('semValorFiscal="true"');
    expect(xml).toContain('<TomadorNome>Festa &amp; &lt;Cia&gt;</TomadorNome>');
    expect(xml).toContain('<ValorIss>4.95</ValorIss>');
  });

  it('produces a PDF', async () => {
    const pdf = await invoiceSimulator.buildPdf(INVOICE);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });
});

describe('billing routes', () => {
  const app = createApp();
  const token = generateJWT(USER as never);
  const initial = env.PAYMENT_SIMULATOR_ENABLED;

  beforeEach(() => {
    vi.restoreAllMocks();
    env.PAYMENT_SIMULATOR_ENABLED = true;
    vi.spyOn(planService, 'getPlanBySlug').mockImplementation(
      async (slug) => DEFAULT_PLANS.find((plan) => plan.slug === slug) as never
    );
  });

  afterEach(() => {
    env.PAYMENT_SIMULATOR_ENABLED = initial;
  });

  it('answers 404 while the simulator is off', async () => {
    env.PAYMENT_SIMULATOR_ENABLED = false;
    const config = await request(app).get('/api/billing/config');
    expect(config.body.data).toEqual({ simulatorEnabled: false, cards: [] });
    const res = await request(app).post('/api/billing/checkout').set('Authorization', `Bearer ${token}`).send({});
    expect(res.status).toBe(404);
  });

  it('requires login', async () => {
    const res = await request(app).get('/api/billing/payments');
    expect(res.status).toBe(401);
  });

  it('does not activate a paid plan without payment while the simulator is on', async () => {
    const select = vi.spyOn(planService, 'selectPlanForUser');
    const res = await request(app)
      .post('/api/plans/select')
      .set('Authorization', `Bearer ${token}`)
      .send({ planSlug: 'company_pro', acceptPolicy: true });
    expect(res.status).toBe(402);
    expect(res.body.code).toBe('PAYMENT_REQUIRED');

    const typeRes = await request(app)
      .patch('/api/plans/account-type')
      .set('Authorization', `Bearer ${token}`)
      .send({ accountType: 'company', acceptPolicy: true });
    expect(typeRes.status).toBe(402);

    const registerRes = await request(app)
      .post('/api/auth/register')
      .send({ name: 'Ana', email: 'nao-criar@fotoqr.local', password: 'Senha@12345', planSlug: 'company_pro' });
    expect(registerRes.status).toBe(402);
    expect(select).not.toHaveBeenCalled();
  });

  it('validates the checkout before creating a charge', async () => {
    const context = { organization: { id: 77, memberRole: 'owner' } };
    const getContext = vi.spyOn(planService, 'getAccountContextForUser').mockResolvedValue(context as never);
    const valid = {
      planSlug: 'company_pro',
      method: 'pix',
      customerName: 'Ana',
      customerDocument: '529.982.247-25',
    };
    const post = (body: object) =>
      request(app).post('/api/billing/checkout').set('Authorization', `Bearer ${token}`).send({ ...valid, ...body });

    expect((await post({ method: 'dinheiro' })).body.code).toBe('INVALID_PAYMENT_METHOD');
    expect((await post({ method: 'card', cardToken: '4111111111111111' })).body.code).toBe('INVALID_TEST_CARD');
    expect((await post({ customerName: '' })).body.code).toBe('INVALID_CUSTOMER_NAME');
    expect((await post({ customerDocument: '123' })).body.code).toBe('INVALID_DOCUMENT');

    // The current plan can only be paid for while it is on trial
    vi.spyOn(planService, 'previewPlanMigration').mockResolvedValue({
      direction: 'same',
      allowed: true,
      blockers: [],
      warnings: [{ code: 'STOP', message: 'Chegou à próxima regra' }],
    } as never);
    getContext.mockResolvedValue({ ...context, subscription: { status: 'active' } } as never);
    expect((await post({})).body.code).toBe('PLAN_ALREADY_ACTIVE');
    getContext.mockResolvedValue({ ...context, subscription: { status: 'trialing' } } as never);
    expect((await post({})).body.code).toBe('MIGRATION_CONFIRMATION_REQUIRED');

    getContext.mockResolvedValue({ organization: { id: 77, memberRole: 'admin' } } as never);
    expect((await post({})).status).toBe(403);
  });
});

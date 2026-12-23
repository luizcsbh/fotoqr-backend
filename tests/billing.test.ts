import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { generateJWT } from '../src/services/auth.service.js';
import { env } from '../src/config/env.js';
import { PlanPayment } from '../src/models/schema.js';
import { paymentGateway } from '../src/services/paymentGateway.service.js';
import { testInvoice } from '../src/services/testInvoice.service.js';
import { testPaymentGateway } from '../src/services/testPaymentGateway.service.js';
import { DEFAULT_PLANS, planService } from '../src/services/plan.service.js';
import { isValidTaxDocument, normalizeTaxDocument } from '../src/utils/taxDocument.js';

// No test here writes to the database: the suite may run against the real DATABASE_URL.
const USER = { id: 999931, email: 'cobranca-test@fotoqr.local', name: 'Ana Cobrança', role: 'user' };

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

describe('test gateway', () => {
  afterEach(() => vi.useRealTimers());

  it('is never used in production', () => {
    const initial = env.NODE_ENV;
    try {
      env.NODE_ENV = 'production';
      expect(paymentGateway.get()).toBeNull();
      env.NODE_ENV = 'development';
      expect(paymentGateway.get()).toBe(testPaymentGateway);
    } finally {
      env.NODE_ENV = initial;
    }
  });

  it('approves or declines according to the test card, and declines any other', async () => {
    const charge = (cardToken: string) =>
      testPaymentGateway.createCharge({ method: 'card', amountCents: 9900, cardToken });
    expect((await charge('test_card_approved')).status).toBe('paid');
    expect((await charge('test_card_declined')).status).toBe('failed');
    expect((await charge('4111111111111111')).status).toBe('failed');
  });

  it('confirms Pix and boleto after a few seconds', async () => {
    vi.useFakeTimers();
    for (const method of ['pix', 'boleto'] as const) {
      const charge = await testPaymentGateway.createCharge({ method, amountCents: 9900 });
      expect(charge.status).toBe('pending');
      expect(charge.paymentCode).toContain('TESTE');
      expect(await testPaymentGateway.getCharge(charge.gatewayId)).toEqual({ status: 'pending' });
      vi.advanceTimersByTime(10_000);
      expect(await testPaymentGateway.getCharge(charge.gatewayId)).toEqual({ status: 'paid', paidAmountCents: 9900 });
    }
  });
});

describe('test invoice', () => {
  const payment = {
    id: 7,
    planName: 'Empresa Pro',
    amountCents: 9900,
    customerName: 'Festa & <Cia>',
    customerDocument: '11222333000181',
    paidAt: new Date('2026-12-22T12:00:00Z'),
  } as PlanPayment;

  it('marks the XML as having no fiscal value and escapes customer data', () => {
    const xml = testInvoice.buildXml(payment);
    expect(xml).toContain('semValorFiscal="true"');
    expect(xml).toContain('<PrestadorNome>SALTO TECNOLOGIA LTDA</PrestadorNome>');
    expect(xml).toContain('<TomadorNome>Festa &amp; &lt;Cia&gt;</TomadorNome>');
    expect(xml).toContain('<ValorIss>4.95</ValorIss>');
  });

  it('produces a PDF', async () => {
    const pdf = await testInvoice.buildPdf(payment);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });
});

describe('billing routes', () => {
  const app = createApp();
  const token = generateJWT(USER as never);
  const createCharge = vi.fn();

  beforeEach(() => {
    vi.restoreAllMocks();
    createCharge.mockReset();
    vi.spyOn(paymentGateway, 'get').mockReturnValue({
      methods: ['card', 'pix'],
      testCards: [],
      createCharge,
      getCharge: vi.fn(),
    });
    vi.spyOn(planService, 'getPlanBySlug').mockImplementation(
      async (slug) => DEFAULT_PLANS.find((plan) => plan.slug === slug) as never
    );
  });

  it('answers 404 while there is no gateway', async () => {
    vi.mocked(paymentGateway.get).mockReturnValue(null);
    const config = await request(app).get('/api/billing/config');
    expect(config.body.data).toEqual({ methods: [], testCards: [] });
    const res = await request(app).post('/api/billing/checkout').set('Authorization', `Bearer ${token}`).send({});
    expect(res.status).toBe(404);
  });

  it('requires login', async () => {
    expect((await request(app).get('/api/billing/payments')).status).toBe(401);
    expect((await request(app).post('/api/billing/checkout').send({})).status).toBe(401);
  });

  it('does not activate a paid plan without payment', async () => {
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

  it('does not give a paid plan at sign-up while there is no gateway', async () => {
    vi.mocked(paymentGateway.get).mockReturnValue(null);
    for (const planSlug of ['personal_plus', 'company_pro', 'company_agency']) {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ name: 'Ana', email: 'nao-criar@fotoqr.local', password: 'Cavalo-Bateria-7', planSlug });
      expect(res.status, planSlug).toBe(402);
      expect(res.body.code).toBe('PAYMENT_REQUIRED');
    }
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

    expect((await post({ method: 'boleto' })).body.code).toBe('INVALID_PAYMENT_METHOD');
    expect((await post({ method: 'card' })).body.code).toBe('CARD_REQUIRED');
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
    expect(createCharge).not.toHaveBeenCalled();
  });
});

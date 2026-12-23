import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { and, desc, eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { db } from '../src/config/database.js';
import { auditLogs, notifications, planPayments, plans, subscriptions, users } from '../src/models/schema.js';
import { ensureSchema } from '../src/config/ensureSchema.js';
import { generateJWT } from '../src/services/auth.service.js';
import { deliveryService } from '../src/services/delivery.service.js';
import { paymentGateway } from '../src/services/paymentGateway.service.js';
import { planService } from '../src/services/plan.service.js';
import { processPlanTerms } from '../src/services/planTerm.service.js';
import { testPaymentGateway } from '../src/services/testPaymentGateway.service.js';
import { addMonths } from '../src/utils/planTerm.js';

// In-memory database and the real audit trail: nothing here reaches DATABASE_URL
vi.mock('../src/config/database.js', async () => (await import('./helpers/memoryDatabase.js')).createMemoryDatabase());
vi.mock('../src/services/audit.service.js', async (importOriginal) => importOriginal());

const app = createApp();
const DAY = 24 * 60 * 60 * 1000;
const PURCHASE = {
  planSlug: 'company_pro',
  method: 'card',
  cardToken: 'test_card_approved',
  customerName: 'Ana Souza',
  customerDocument: '52998224725',
  acceptPolicy: true,
};

let accounts = 0;
async function createAccount(type: 'personal' | 'company' = 'personal') {
  accounts += 1;
  const email = `preco${accounts}@example.com`;
  const [user] = await db.insert(users).values({ name: `Conta ${accounts}`, email, passwordHash: 'x' }).returning();
  const org = await planService.provisionWorkspaceForUser(user.id, user.name, type);
  return { id: user.id, email, org, token: generateJWT(user, { mfa: true }) };
}
type Account = Awaited<ReturnType<typeof createAccount>>;

const post = (url: string, account: Account, body: object) => request(app).post(url).set('Authorization', `Bearer ${account.token}`).send(body);
const buy = (account: Account, extra: object = {}) => post('/api/billing/checkout', account, { ...PURCHASE, ...extra });
const context = (account: Account) => planService.getAccountContextForUser(account.id);
const setEnd = (account: Account, end: Date | null) =>
  db.update(subscriptions).set({ currentPeriodEnd: end }).where(eq(subscriptions.organizationId, account.org));
const inDays = (days: number) => new Date(Date.now() + days * DAY);
const termNotices = (account: Account) =>
  db.select().from(notifications).where(and(eq(notifications.userId, account.id), eq(notifications.type, 'PLAN_TERM')));

beforeAll(() => ensureSchema(), 60_000);
beforeEach(() => vi.spyOn(deliveryService, 'isEmailConfigured').mockReturnValue(false));
afterEach(() => vi.restoreAllMocks());

describe('O preço é decidido pelo servidor', () => {
  it('ignora preço, desconto e status enviados pelo navegador', async () => {
    const charge = vi.spyOn(testPaymentGateway, 'createCharge');
    const account = await createAccount();
    const res = await buy(account, { priceCents: 1, amountCents: 1, price: 0, discount: 100, status: 'paid', plan: { priceCents: 1 }, organizationId: 1 });
    expect(res.status).toBe(201);
    expect(res.body.data.amountCents).toBe(9900);
    expect(charge.mock.calls[0][0].amountCents).toBe(9900);
    const [saved] = await db.select().from(planPayments).orderBy(desc(planPayments.id)).limit(1);
    expect(saved).toMatchObject({ amountCents: 9900, organizationId: account.org });
  });

  it('cartão recusado com "status: paid" não ativa nada', async () => {
    const account = await createAccount();
    expect((await buy(account, { cardToken: 'test_card_declined', status: 'paid' })).body.data.status).toBe('failed');
    expect((await context(account)).plan.slug).toBe('personal_free');
  });

  it.each([{ slug: 'company_pro', priceCents: 1 }, ['company_pro'], 'COMPANY_PRO', 'company_enterprise', 'personal_free'])('recusa o plano %j', async (planSlug) => {
    const account = await createAccount();
    expect((await buy(account, { planSlug, priceCents: 1 })).status).toBeGreaterThanOrEqual(400);
    expect((await context(account)).plan.slug).toBe('personal_free');
  });

  it('cobra o preço do banco, que não volta ao do código quando o servidor reinicia', async () => {
    await db.update(plans).set({ priceCents: 12990 }).where(eq(plans.slug, 'company_pro'));
    await planService.seedPlans();
    expect((await buy(await createAccount())).body.data.amountCents).toBe(12990);
    await db.update(plans).set({ priceCents: 9900 }).where(eq(plans.slug, 'company_pro'));
  });
});

describe('O valor recebido é conferido', () => {
  it.each([1, 9899, 9901, 0, NaN])('cartão: recebidos %s centavos em vez de 9900', async (paidAmountCents) => {
    vi.spyOn(testPaymentGateway, 'createCharge').mockResolvedValue({ gatewayId: `x${paidAmountCents}`, status: 'paid', paidAmountCents });
    const account = await createAccount();
    const res = await buy(account);
    expect(res.body.data).toMatchObject({ status: 'failed', hasInvoice: false });
    expect((await context(account)).plan.slug).toBe('personal_free');
    const trail = await db.select().from(auditLogs).where(eq(auditLogs.action, 'PLAN_PAYMENT_MISMATCH')).orderBy(desc(auditLogs.id)).limit(1);
    expect(trail[0].userId).toBe(account.id);
  });

  it('Pix: valor errado não ativa, valor certo ativa', async () => {
    for (const [paidAmountCents, plan] of [[100, 'personal_free'], [9900, 'company_pro']] as const) {
      const account = await createAccount();
      const { id } = (await buy(account, { method: 'pix' })).body.data;
      vi.spyOn(testPaymentGateway, 'getCharge').mockResolvedValue({ status: 'paid', paidAmountCents });
      await request(app).get(`/api/billing/payments/${id}`).set('Authorization', `Bearer ${account.token}`).expect(200);
      expect((await context(account)).plan.slug).toBe(plan);
    }
  });

  it('se o preço mudar com o Pix em aberto, vale o valor cobrado', async () => {
    const account = await createAccount();
    const { id } = (await buy(account, { method: 'pix' })).body.data;
    await db.update(plans).set({ priceCents: 20000 }).where(eq(plans.slug, 'company_pro'));
    vi.spyOn(testPaymentGateway, 'getCharge').mockResolvedValue({ status: 'paid', paidAmountCents: 9900 });
    const res = await request(app).get(`/api/billing/payments/${id}`).set('Authorization', `Bearer ${account.token}`);
    expect(res.body.data).toMatchObject({ status: 'paid', amountCents: 9900 });
    await db.update(plans).set({ priceCents: 9900 }).where(eq(plans.slug, 'company_pro'));
  });
});

describe('Validade do plano pago', () => {
  const daysLeft = async (account: Account) => ((await context(account)).subscription.currentPeriodEnd!.getTime() - Date.now()) / DAY;

  it('vale 1 mês e depois segue os limites do plano grátis, sem apagar a assinatura', async () => {
    const account = await createAccount();
    await buy(account);
    expect(await daysLeft(account)).toBeGreaterThan(27.9);
    expect(await daysLeft(account)).toBeLessThan(31.1);
    await setEnd(account, inDays(-1));
    const ctx = await context(account);
    expect(ctx.plan.slug).toBe('personal_free');
    expect(ctx.subscription).toMatchObject({ status: 'past_due', planSlug: 'company_pro', renewable: true });
  });

  it('não deixa pagar de novo cedo demais; na última semana, soma aos dias que restam', async () => {
    const account = await createAccount();
    await buy(account);
    expect((await buy(account)).body.code).toBe('PLAN_ALREADY_ACTIVE');
    await setEnd(account, inDays(5));
    await buy(account).expect(201);
    expect(await daysLeft(account)).toBeGreaterThan(32);
    expect((await buy(account)).body.code).toBe('PLAN_ALREADY_ACTIVE');
  });

  it('renovar depois de vencido conta a partir de hoje', async () => {
    const account = await createAccount();
    await buy(account);
    await setEnd(account, inDays(-20));
    await buy(account).expect(201);
    expect(await daysLeft(account)).toBeGreaterThan(27.9);
    expect((await context(account)).plan.slug).toBe('company_pro');
  });

  it('pagar durante o teste grátis troca o teste por 1 mês', async () => {
    const account = await createAccount('company');
    await buy(account).expect(201);
    expect(await daysLeft(account)).toBeLessThan(31.1);
    expect((await context(account)).subscription.status).toBe('active');
  });

  it('plano liberado pelo administrador e plano grátis não vencem', async () => {
    const account = await createAccount();
    await planService.updateOrganizationPlan(account.org, { planSlug: 'company_agency', status: 'manual_grant' });
    expect((await context(account)).subscription).toMatchObject({ currentPeriodEnd: null, renewable: false });
    const free = await createAccount();
    expect((await context(free)).subscription.currentPeriodEnd).toBeNull();
  });

  it.each([
    ['2027-01-31T12:00:00Z', 1, '2027-02-28T12:00:00.000Z'],
    ['2028-01-31T12:00:00Z', 1, '2028-02-29T12:00:00.000Z'],
    ['2026-12-23T12:00:00Z', 1, '2027-01-23T12:00:00.000Z'],
    ['2028-02-29T12:00:00Z', 12, '2029-02-28T12:00:00.000Z'],
  ])('%s + %i mês(es)', (start, months, end) => expect(addMonths(new Date(start), months).toISOString()).toBe(end));
});

describe('Avisos de vencimento', () => {
  it('avisa 7 dias antes, 1 dia antes e no fim, uma vez cada, mesmo se a pessoa apagar o aviso', async () => {
    const account = await createAccount();
    await buy(account);
    await processPlanTerms();
    expect(await termNotices(account)).toHaveLength(0);
    const end = inDays(6);
    await setEnd(account, end);
    await processPlanTerms();
    expect(await termNotices(account)).toHaveLength(1);
    await db.delete(notifications).where(eq(notifications.userId, account.id));
    await processPlanTerms();
    expect(await termNotices(account)).toHaveLength(0);
    await processPlanTerms(new Date(end.getTime() - DAY / 2));
    await processPlanTerms(new Date(end.getTime() + DAY));
    await processPlanTerms(new Date(end.getTime() + 2 * DAY));
    const titles = (await termNotices(account)).map((n) => n.title);
    expect(titles).toHaveLength(2);
    expect(titles[1]).toBe('O plano Empresa Pro terminou');
  });

  it('avisa também o fim do teste grátis, por e-mail quando configurado', async () => {
    vi.mocked(deliveryService.isEmailConfigured).mockReturnValue(true);
    const mail = vi.spyOn(deliveryService, 'sendMail').mockResolvedValue('ok');
    const account = await createAccount('company');
    await setEnd(account, inDays(0.5));
    await processPlanTerms();
    expect(mail.mock.calls.filter(([m]) => m.to === account.email)).toHaveLength(1);
    expect((await termNotices(account))[0].title).toContain('O teste do plano Empresa Pro termina em');
  });

  it('sem cobrança online, orienta a falar com a equipe em vez de renovar', async () => {
    vi.spyOn(paymentGateway, 'get').mockReturnValue(null);
    const account = await createAccount('company');
    await setEnd(account, inDays(3));
    await processPlanTerms();
    expect((await termNotices(account))[0].message).toContain('fale com a equipe FotoQR');
  });
});

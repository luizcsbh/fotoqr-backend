import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { and, desc, eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { db } from '../src/config/database.js';
import { auditLogs, notifications, organizationMembers, planPayments, subscriptions, users } from '../src/models/schema.js';
import { ensureSchema } from '../src/config/ensureSchema.js';
import { generateJWT } from '../src/services/auth.service.js';
import { deliveryService } from '../src/services/delivery.service.js';
import { paymentGateway } from '../src/services/paymentGateway.service.js';
import { planService } from '../src/services/plan.service.js';
import { processPlanTerms } from '../src/services/planTerm.service.js';
import { testPaymentGateway } from '../src/services/testPaymentGateway.service.js';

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
  const email = `assinante${accounts}@example.com`;
  const [user] = await db.insert(users).values({ name: `Conta ${accounts}`, email, passwordHash: 'x' }).returning();
  const org = await planService.provisionWorkspaceForUser(user.id, user.name, type);
  const [fresh] = await db.select().from(users).where(eq(users.id, user.id));
  return { id: user.id, email, org, token: generateJWT(fresh, { mfa: true }) };
}
type Account = Awaited<ReturnType<typeof createAccount>>;

const call = (method: 'get' | 'post', url: string, account: Account, body?: object) => {
  const req = request(app)[method](url).set('Authorization', `Bearer ${account.token}`);
  return body ? req.send(body) : req;
};
const buy = (account: Account, extra: object = {}) => call('post', '/api/billing/checkout', account, { ...PURCHASE, ...extra });
const get = async (account: Account) => (await call('get', '/api/billing/subscription', account).expect(200)).body.data;
const cancel = (account: Account, reason?: unknown) => call('post', '/api/billing/subscription/cancel', account, { reason });
const resume = (account: Account) => call('post', '/api/billing/subscription/resume', account, {});
const planInUse = async (account: Account) => (await planService.getAccountContextForUser(account.id)).plan.slug;
const setSubscription = (account: Account, values: Partial<typeof subscriptions.$inferInsert>) =>
  db.update(subscriptions).set(values).where(eq(subscriptions.organizationId, account.org));
const subscriber = async () => {
  const account = await createAccount();
  await buy(account).expect(201);
  return account;
};

beforeAll(() => ensureSchema(), 60_000);
beforeEach(() => vi.spyOn(deliveryService, 'isEmailConfigured').mockReturnValue(false));
afterEach(() => vi.restoreAllMocks());

describe('Consulta da assinatura', () => {
  it('assinatura ativa: plano, valor, datas, último pagamento e ações', async () => {
    const account = await subscriber();
    const data = await get(account);
    expect(data).toMatchObject({
      state: 'active',
      plan: { slug: 'company_pro', name: 'Empresa Pro', priceCents: 9900, billingInterval: 'monthly' },
      canceledAt: null,
      lastPayment: { method: 'card', cardLast4: '1111', customerName: 'Ana Souza', amountCents: 9900 },
      actions: { pay: false, change: true, cancel: true, resume: false },
    });
    expect(new Date(data.subscriberSince).toDateString()).toBe(new Date().toDateString());
    expect(new Date(data.currentPeriodEnd).getTime()).toBeGreaterThan(Date.now() + 27 * DAY);
    expect(JSON.stringify(data)).not.toContain('52998224725');
  });

  it('"assinante desde" é o primeiro pagamento, não o último', async () => {
    const account = await subscriber();
    await db.update(planPayments).set({ paidAt: new Date('2026-03-10T15:00:00Z') }).where(eq(planPayments.organizationId, account.org));
    await setSubscription(account, { currentPeriodEnd: new Date(Date.now() + DAY) });
    await buy(account).expect(201);
    expect((await get(account)).subscriberSince).toBe('2026-03-10T15:00:00.000Z');
  });

  it('sem assinatura: plano grátis, nada a cancelar', async () => {
    const data = await get(await createAccount());
    expect(data).toMatchObject({ state: 'free', subscriberSince: null, lastPayment: null, actions: { pay: false, cancel: false, resume: false } });
  });

  it.each([
    ['active', -1, 'past_due'],
    ['trialing', -1, 'expired'],
    ['trialing', 5, 'trialing'],
    ['canceled', null, 'canceled'],
    ['past_due', null, 'past_due'],
    ['manual_grant', null, 'active'],
  ] as const)('status %s com fim em %s dia(s) aparece como %s', async (status, days, state) => {
    const account = await createAccount('company');
    await setSubscription(account, { status, currentPeriodEnd: days === null ? null : new Date(Date.now() + days * DAY) });
    expect((await get(account)).state).toBe(state);
  });

  it('funciona em produção, sem gateway: consulta sim, pagamento não', async () => {
    vi.spyOn(paymentGateway, 'get').mockReturnValue(null);
    const account = await createAccount('company');
    expect(await get(account)).toMatchObject({ state: 'trialing', actions: { pay: false, cancel: true } });
    expect((await call('get', '/api/billing/payments', account).expect(200)).body.data).toEqual([]);
    expect((await buy(account)).status).toBe(404);
  });
});

describe('Cancelamento', () => {
  it('mantém o acesso até o fim do período pago, registra a data e o motivo e preserva os pagamentos', async () => {
    const account = await subscriber();
    const { currentPeriodEnd } = await get(account);
    const res = await cancel(account, '  Evento já passou  ').expect(200);
    expect(res.body.data).toMatchObject({ state: 'canceling', currentPeriodEnd, actions: { cancel: false, resume: true } });
    expect(await planInUse(account)).toBe('company_pro');
    const [row] = await db.select().from(subscriptions).where(eq(subscriptions.organizationId, account.org));
    expect(row.cancelReason).toBe('Evento já passou');
    expect(row.canceledAt).toBeInstanceOf(Date);
    expect((await call('get', '/api/billing/payments', account)).body.data).toHaveLength(1);

    await setSubscription(account, { currentPeriodEnd: new Date(Date.now() - 1000) });
    expect((await get(account)).state).toBe('canceled');
    expect(await planInUse(account)).toBe('personal_free');
  });

  it('repetir o pedido não muda nada e registra uma vez só', async () => {
    const account = await subscriber();
    await cancel(account).expect(200);
    const { canceledAt } = await get(account);
    await cancel(account, 'outro motivo').expect(200);
    expect((await get(account)).canceledAt).toBe(canceledAt);
    const trail = await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'SUBSCRIPTION_CANCEL'), eq(auditLogs.userId, account.id)));
    expect(trail).toHaveLength(1);
  });

  it('pode ser desfeito até o fim do período, e não depois', async () => {
    const account = await subscriber();
    await cancel(account);
    expect((await resume(account).expect(200)).body.data).toMatchObject({ state: 'active', canceledAt: null });
    expect((await resume(account)).body.code).toBe('NOTHING_TO_RESUME');
    await cancel(account);
    await setSubscription(account, { currentPeriodEnd: new Date(Date.now() - 1000) });
    expect((await resume(account)).status).toBe(409);
  });

  it('plano liberado pelo administrador, sem data de fim, termina na hora', async () => {
    const account = await createAccount();
    await planService.updateOrganizationPlan(account.org, { planSlug: 'company_agency', status: 'manual_grant' });
    expect((await cancel(account).expect(200)).body.data.state).toBe('canceled');
    expect(await planInUse(account)).toBe('personal_free');
  });

  it('assinar de novo limpa o cancelamento', async () => {
    const account = await subscriber();
    await cancel(account);
    await setSubscription(account, { currentPeriodEnd: new Date(Date.now() - 1000) });
    await buy(account).expect(201);
    expect(await get(account)).toMatchObject({ state: 'active', canceledAt: null });
  });

  it('um Pix aberto não reativa a assinatura cancelada', async () => {
    const account = await subscriber();
    const { id } = (await buy(account, { planSlug: 'company_agency', method: 'pix' }).expect(201)).body.data;
    await cancel(account).expect(200);
    vi.spyOn(testPaymentGateway, 'getCharge').mockResolvedValue({ status: 'paid', paidAmountCents: 24900 });
    expect((await call('get', `/api/billing/payments/${id}`, account)).body.data.status).toBe('canceled');
    expect((await get(account)).state).toBe('canceling');
  });

  it('recusa sem assinatura, sem login, motivo longo ou inválido', async () => {
    expect((await cancel(await createAccount())).body.code).toBe('NOTHING_TO_CANCEL');
    expect((await request(app).post('/api/billing/subscription/cancel').send({})).status).toBe(401);
    const account = await subscriber();
    expect((await cancel(account, 'x'.repeat(501))).status).toBe(400);
    expect((await cancel(account, { a: 1 })).status).toBe(400);
    expect((await get(account)).state).toBe('active');
  });

  it('avisa quando o acesso termina, sem pedir para renovar', async () => {
    const account = await subscriber();
    await cancel(account);
    const end = new Date(Date.now() + 2 * DAY);
    await setSubscription(account, { currentPeriodEnd: end });
    await processPlanTerms();
    await processPlanTerms(new Date(end.getTime() + 1000));
    const notices = await db.select().from(notifications).where(and(eq(notifications.userId, account.id), eq(notifications.type, 'PLAN_TERM')));
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toContain('contratar de novo quando quiser');
  });
});

describe('Só o dono mexe na própria assinatura', () => {
  it('o administrador da equipe vê, mas não cancela nem paga; o colaborador nem vê', async () => {
    const owner = await subscriber();
    const member = await createAccount();
    await db.update(users).set({ defaultOrganizationId: owner.org }).where(eq(users.id, member.id));
    const [row] = await db.insert(organizationMembers).values({ organizationId: owner.org, userId: member.id, role: 'admin' }).returning();
    expect((await get(member)).actions).toEqual({ pay: false, change: false, cancel: false, resume: false });
    expect((await cancel(member)).status).toBe(403);
    expect((await resume(member)).status).toBe(403);
    expect((await buy(member, { planSlug: 'company_agency' })).status).toBe(403);
    await db.update(organizationMembers).set({ role: 'member' }).where(eq(organizationMembers.id, row.id));
    expect((await call('get', '/api/billing/subscription', member)).status).toBe(403);
    expect((await get(owner)).state).toBe('active');
  });

  it('identificadores enviados no pedido são ignorados', async () => {
    const victim = await subscriber();
    const attacker = await subscriber();
    await call('post', `/api/billing/subscription/cancel?organizationId=${victim.org}`, attacker, { organizationId: victim.org, userId: victim.id, id: 1 });
    expect((await get(victim)).state).toBe('active');
    expect((await get(attacker)).state).toBe('canceling');
  });
});

describe('Troca de plano', () => {
  it('a prévia traz os valores do servidor e o período que se perde', async () => {
    const account = await subscriber();
    const { body } = await call('get', '/api/plans/migration-preview?planSlug=company_agency', account).expect(200);
    expect(body.data).toMatchObject({ direction: 'upgrade', fromPlan: { priceCents: 9900 }, toPlan: { priceCents: 24900, billingInterval: 'monthly' } });
    expect(body.data.losesTermUntil).toBe((await get(account)).currentPeriodEnd);
    await buy(account, { planSlug: 'company_agency' }).expect(201);
    expect((await get(account)).plan.slug).toBe('company_agency');
  });
});

describe('Pagamentos', () => {
  it('histórico paginado, do mais novo para o mais antigo, só da própria conta', async () => {
    const account = await createAccount();
    for (let i = 0; i < 12; i += 1) await buy(account, { cardToken: 'test_card_declined' }).expect(201);
    const first = await call('get', '/api/billing/payments', account).expect(200);
    expect(first.body.pagination).toEqual({ total: 12, page: 1, totalPages: 2 });
    expect(first.body.data).toHaveLength(10);
    expect(first.body.data[0].id).toBeGreaterThan(first.body.data[9].id);
    expect((await call('get', '/api/billing/payments?page=2', account)).body.data).toHaveLength(2);
    for (const query of ['page=0', 'page=abc', 'limit=-1', 'page=1;drop table']) {
      expect((await call('get', `/api/billing/payments?${encodeURI(query)}`, account)).body.data).toHaveLength(10);
    }
    expect((await call('get', '/api/billing/payments', await createAccount())).body.data).toEqual([]);
  });

  it('gateway fora do ar: a compra falha, o plano não muda e dá para tentar de novo', async () => {
    const account = await createAccount();
    vi.spyOn(testPaymentGateway, 'createCharge').mockRejectedValueOnce(new Error('timeout'));
    expect((await buy(account)).status).toBe(502);
    expect(await planInUse(account)).toBe('personal_free');
    await buy(account).expect(201);
    expect(await planInUse(account)).toBe('company_pro');
  });

  it('gateway fora do ar na consulta: o Pix continua pendente', async () => {
    const account = await createAccount();
    const { id } = (await buy(account, { method: 'pix' })).body.data;
    vi.spyOn(testPaymentGateway, 'getCharge').mockRejectedValue(new Error('timeout'));
    expect((await call('get', `/api/billing/payments/${id}`, account).expect(200)).body.data.status).toBe('pending');
  });

  it('confirmação repetida do mesmo pagamento soma um mês só', async () => {
    const account = await createAccount();
    const { id } = (await buy(account, { method: 'pix' })).body.data;
    vi.spyOn(testPaymentGateway, 'getCharge').mockResolvedValue({ status: 'paid', paidAmountCents: 9900 });
    await Promise.all(Array.from({ length: 5 }, () => call('get', `/api/billing/payments/${id}`, account)));
    const { currentPeriodEnd } = await get(account);
    expect(new Date(currentPeriodEnd).getTime()).toBeLessThan(Date.now() + 32 * DAY);
  });

  it('clique duplo em pagar cobra uma vez só', async () => {
    const account = await createAccount();
    const original = testPaymentGateway.createCharge.bind(testPaymentGateway);
    const charge = vi.spyOn(testPaymentGateway, 'createCharge').mockImplementation(async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return original(input);
    });
    const statuses = (await Promise.all([buy(account), buy(account), buy(account)])).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409]);
    expect(charge).toHaveBeenCalledTimes(1);
    const rows = await db.select().from(planPayments).where(eq(planPayments.organizationId, account.org)).orderBy(desc(planPayments.id));
    expect(rows.map((r) => r.status)).toEqual(['paid']);
  });
});

describe('Status definido pelo administrador', () => {
  it.each(['canceled', 'past_due'] as const)('%s tira os recursos do plano; conceder um plano devolve', async (status) => {
    const account = await createAccount();
    await planService.updateOrganizationPlan(account.org, { planSlug: 'company_agency', status });
    expect(await planInUse(account)).toBe('personal_free');
    await planService.updateOrganizationPlan(account.org, { planSlug: 'company_agency' });
    expect(await planInUse(account)).toBe('company_agency');
  });
});

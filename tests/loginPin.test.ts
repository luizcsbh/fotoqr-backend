import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { ensureSchema } from '../src/config/ensureSchema.js';
import { db } from '../src/config/database.js';
import { auditLogs, loginPins, users } from '../src/models/schema.js';
import { deliveryService } from '../src/services/delivery.service.js';
import { planService } from '../src/services/plan.service.js';
import { securityAlertService } from '../src/services/securityAlert.service.js';

// In-memory database and the real audit trail (tests/setup.ts mocks it for the other files)
vi.mock('../src/config/database.js', async () => (await import('./helpers/memoryDatabase.js')).createMemoryDatabase());
vi.mock('../src/services/audit.service.js', async (importOriginal) => importOriginal());

const app = createApp();
const PASSWORD = 'Xk9!vbTq#22pL';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';
const mails = vi.spyOn(deliveryService, 'sendMail').mockResolvedValue('ok');
const emailConfigured = vi.spyOn(deliveryService, 'isEmailConfigured');

let people = 0;
let hash: string;
const send = (client: ReturnType<typeof request> | ReturnType<typeof request.agent>, url: string, body: object, ip: string, agent: string) =>
  client.post(url).set('X-Forwarded-For', ip).set('User-Agent', agent).send(body);

/** Account with one normal login already made on Chrome, from `ip`, in the browser `home`. */
async function createAccount() {
  people += 1;
  const email = `pessoa${people}@example.com`;
  const ip = `30.0.${people}.1`;
  const [user] = await db.insert(users).values({ name: 'Pessoa', email, passwordHash: hash }).returning();
  await planService.provisionWorkspaceForUser(user.id, user.name, 'personal', undefined, 'personal_free');
  const home = request.agent(app);
  const first = await send(home, '/api/auth/login', { email, password: PASSWORD }, ip, CHROME);
  expect(first.body.user.id).toBe(user.id);
  await securityAlertService.idle();
  mails.mockClear();
  const login = (from = '99.0.0.1', agent = IPHONE) => send(request(app), '/api/auth/login', { email, password: PASSWORD }, from, agent);
  return { user, email, ip, home, login };
}
const confirm = (challengeToken: string, pin: unknown) => send(request(app), '/api/auth/pin', { challengeToken, pin }, '99.0.0.1', IPHONE);
const lastPin = () => mails.mock.calls.at(-1)![0].html.match(/>(\d{6})</)![1];
const wrong = (pin: string) => (pin === '000000' ? '111111' : '000000');
const sessionOf = (res: request.Response) =>
  ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('fotoqr_token='));

beforeAll(async () => {
  hash = await bcrypt.hash(PASSWORD, 4);
  await ensureSchema();
}, 60_000);
beforeEach(() => {
  emailConfigured.mockReturnValue(true);
  mails.mockClear();
});

describe('Quando pede o PIN', () => {
  it('aparelho novo: só abre a sessão com o PIN do e-mail', async () => {
    const { user, email, login } = await createAccount();
    const first = await login();
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ pinRequired: true, email: 'pe***@example.com' });
    expect(first.body.user).toBeUndefined();
    expect(sessionOf(first)).toBeUndefined();
    expect(mails.mock.calls[0][0].to).toBe(email);
    const pin = lastPin();
    expect(JSON.stringify(first.body)).not.toContain(pin);
    expect(mails.mock.calls[0][0].subject).not.toContain(pin);
    expect(JSON.stringify(await db.select().from(loginPins))).not.toContain(pin);

    const done = await confirm(first.body.challengeToken, pin);
    expect(done.status).toBe(200);
    expect(done.body.user.id).toBe(user.id);
    expect(sessionOf(done)).toBeTruthy();
    // Works once
    expect((await confirm(first.body.challengeToken, pin)).status).toBe(401);
  });

  it('navegador novo em outra rede pede; na rede de sempre, não', async () => {
    const { login, ip } = await createAccount();
    expect((await login('99.0.0.9', CHROME)).body.pinRequired).toBe(true);
    expect((await login(ip, CHROME)).body.user).toBeTruthy();
  });

  it('navegador já usado não pede, mesmo em outra rede ou depois de sair', async () => {
    const { email, home } = await createAccount();
    await home.post('/api/auth/logout').expect(200);
    const res = await send(home, '/api/auth/login', { email, password: PASSWORD }, '98.0.0.1', CHROME);
    expect(res.body.user).toBeTruthy();
    expect(mails).not.toHaveBeenCalled();
  });

  it('5 senhas erradas: pede até no navegador conhecido', async () => {
    const { email, home } = await createAccount();
    for (let i = 0; i < 5; i += 1) await send(request(app), '/api/auth/login', { email, password: 'Senha-Errada-1' }, '97.0.0.1', CHROME);
    const res = await send(home, '/api/auth/login', { email, password: PASSWORD }, '98.0.0.1', CHROME);
    expect(res.body.pinRequired).toBe(true);
  });

  it('senha errada nunca envia PIN', async () => {
    const { email } = await createAccount();
    await send(request(app), '/api/auth/login', { email, password: 'Senha-Errada-1' }, '99.0.0.1', IPHONE).expect(401);
    expect(mails).not.toHaveBeenCalled();
  });

  it('sem e-mail configurado o login continua; com falha no envio, não abre a sessão', async () => {
    const { login } = await createAccount();
    mails.mockRejectedValueOnce(new Error('fora do ar'));
    const failed = await login();
    expect(failed.status).toBe(503);
    expect(sessionOf(failed)).toBeUndefined();
    emailConfigured.mockReturnValue(false);
    expect((await login()).body.user).toBeTruthy();
  });
});

describe('Proteção do PIN', () => {
  it('5 erros cancelam o PIN, mesmo com o certo depois, e avisam o dono', async () => {
    const { user, login } = await createAccount();
    const { challengeToken } = (await login()).body;
    const pin = lastPin();
    for (const status of [400, 400, 400, 400, 401]) expect((await confirm(challengeToken, wrong(pin))).status).toBe(status);
    expect((await confirm(challengeToken, pin)).status).toBe(401);
    await securityAlertService.idle();
    const actions = (await db.select().from(auditLogs).where(eq(auditLogs.userId, user.id))).map((row) => row.action);
    expect(actions.filter((a) => a === 'AUTH_PIN_FAILED')).toHaveLength(5);
    expect(actions).toContain('SECURITY_ALERT');
  });

  it('tentativas em paralelo também contam', async () => {
    const { user, login } = await createAccount();
    const { challengeToken } = (await login()).body;
    const pin = wrong(lastPin());
    await Promise.all(Array.from({ length: 12 }, () => confirm(challengeToken, pin)));
    expect((await db.select().from(loginPins).where(eq(loginPins.userId, user.id)))[0].attempts).toBe(5);
  });

  it('expira em 10 minutos', async () => {
    const { user, login } = await createAccount();
    const { challengeToken } = (await login()).body;
    await db.update(loginPins).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(loginPins.userId, user.id));
    expect((await confirm(challengeToken, lastPin())).status).toBe(401);
  });

  it('não aceita PIN de outra conta, prova falsa nem conta com senha trocada', async () => {
    const a = await createAccount();
    const b = await createAccount();
    const first = (await a.login()).body.challengeToken;
    const pinA = lastPin();
    const second = (await b.login()).body.challengeToken;
    if (pinA !== lastPin()) expect((await confirm(second, pinA)).status).toBe(400);
    for (const token of ['lixo', undefined, a.user.id]) expect((await confirm(token as string, pinA)).status).toBe(401);
    for (const pin of [undefined, '12345', { a: 1 }]) expect((await confirm(first, pin)).status).toBe(400);
    await db.update(users).set({ tokenVersion: 1 }).where(eq(users.id, a.user.id));
    expect((await confirm(first, pinA)).status).toBe(401);
  });

  it('reenviar troca o PIN, com espera de 1 minuto e no máximo 3 envios', async () => {
    const { user, login } = await createAccount();
    const { challengeToken } = (await login()).body;
    const old = lastPin();
    const resend = () => send(request(app), '/api/auth/pin/resend', { challengeToken }, '99.0.0.1', IPHONE);
    const later = () => db.update(loginPins).set({ sentAt: new Date(Date.now() - 61_000) }).where(eq(loginPins.userId, user.id));
    expect((await resend()).status).toBe(429);
    await later();
    const again = await resend();
    expect(again.status).toBe(200);
    if (old !== lastPin()) expect((await confirm(again.body.challengeToken, old)).status).toBe(400);
    await later();
    await resend().expect(200);
    await later();
    expect((await resend()).status).toBe(429);
    expect((await confirm(again.body.challengeToken, lastPin())).status).toBe(200);
  });

  it('no máximo 5 PINs por hora para a mesma conta', async () => {
    const { login } = await createAccount();
    for (let i = 0; i < 5; i += 1) await login().expect(200);
    expect((await login()).status).toBe(429);
    expect(mails).toHaveBeenCalledTimes(5);
  });
});

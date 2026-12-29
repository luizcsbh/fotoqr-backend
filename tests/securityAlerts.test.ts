import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { and, desc, eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { db } from '../src/config/database.js';
import { auditLogs, notifications, users } from '../src/models/schema.js';
import { ensureSchema } from '../src/config/ensureSchema.js';
import { generateJWT } from '../src/services/auth.service.js';
import { deliveryService } from '../src/services/delivery.service.js';
import { planService } from '../src/services/plan.service.js';
import { securityAlertService } from '../src/services/securityAlert.service.js';
import { twoFactorService } from '../src/services/twoFactor.service.js';
import { describeDevice } from '../src/utils/device.js';

// In-memory database and the real audit trail (tests/setup.ts mocks it for the other files)
vi.mock('../src/config/database.js', async () => (await import('./helpers/memoryDatabase.js')).createMemoryDatabase());
vi.mock('../src/services/audit.service.js', async (importOriginal) => importOriginal());

const app = createApp();
const PASSWORD = 'Cavalo-Bateria-7';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

let hash: string;
let admin: { id: number; token: string };
const mails = vi.spyOn(deliveryService, 'sendMail').mockResolvedValue('ok');
vi.spyOn(deliveryService, 'isEmailConfigured').mockReturnValue(true);

async function createAccount(name: string, email = `${name}@example.com`) {
  const [user] = await db.insert(users).values({ name, email, passwordHash: hash }).returning();
  await planService.provisionWorkspaceForUser(user.id, name, 'personal');
  return { id: user.id, email, token: generateJWT(user, { mfa: true }) };
}

const login = (email: string, password: string, ip: string, agent = CHROME) =>
  request(app).post('/api/auth/login').set('X-Forwarded-For', ip).set('User-Agent', agent).send({ email, password });

/** Logs in and, when the login is suspicious, confirms it with the PIN of the e-mail. */
async function enter(email: string, ip: string, agent = CHROME) {
  const first = await login(email, PASSWORD, ip, agent).expect(200);
  if (!first.body.pinRequired) return;
  const pin = mails.mock.calls.at(-1)![0].html.match(/>(\d{6})</)![1];
  await request(app).post('/api/auth/pin').set('X-Forwarded-For', ip).set('User-Agent', agent)
    .send({ challengeToken: first.body.challengeToken, pin }).expect(200);
}
/** E-mails sent, except the PINs. */
const alertMails = () => mails.mock.calls.map(([m]) => m).filter((m) => !m.subject.startsWith('Confirme que é você'));

async function alertsOf(rule: string) {
  await securityAlertService.idle();
  const rows = await db.select().from(auditLogs).where(eq(auditLogs.action, 'SECURITY_ALERT')).orderBy(desc(auditLogs.id));
  return rows.filter((r) => (r.metadata as { rule: string }).rule === rule);
}
const inbox = (userId: number) =>
  db.select().from(notifications).where(and(eq(notifications.userId, userId), eq(notifications.type, 'SECURITY_ALERT')));

beforeAll(async () => {
  await ensureSchema();
  hash = await bcrypt.hash(PASSWORD, 4);
  admin = await createAccount('admin', 'admin@fotoqr.com');
}, 60_000);
beforeEach(() => mails.mockClear());

describe('Registro de acessos', () => {
  it('guarda quem entrou, o endereço e o aparelho', async () => {
    const user = await createAccount('registro');
    const agent = request.agent(app);
    await agent.post('/api/auth/login').set('User-Agent', IPHONE).set('X-Forwarded-For', '20.0.0.1').send({ email: user.email, password: PASSWORD }).expect(200);
    await agent.post('/api/auth/logout').set('User-Agent', IPHONE).expect(200);
    const rows = await db.select().from(auditLogs).where(eq(auditLogs.userId, user.id)).orderBy(auditLogs.id);
    expect(rows.map((r) => r.action)).toEqual(['AUTH_LOGIN', 'AUTH_LOGOUT']);
    expect(rows[0]).toMatchObject({ ipAddress: '20.0.0.1', metadata: { device: 'Safari no iPhone' } });
    expect(JSON.stringify(rows)).not.toContain(PASSWORD);
  });

  it('registra o bloqueio por excesso de tentativas uma única vez', async () => {
    const user = await createAccount('bloqueio');
    for (let i = 0; i < 14; i += 1) await login(user.email, 'Senha-Errada-1', '20.0.0.2');
    const rows = await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'AUTH_RATE_LIMITED'), eq(auditLogs.actorEmail, user.email)));
    expect(rows).toHaveLength(1);
  });

  it.each([
    [CHROME, 'Chrome no Windows'],
    [`${CHROME} Edg/140.0`, 'Edge no Windows'],
    ['Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36', 'Chrome no Android'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0', 'Firefox no Linux'],
    ['curl/8.0', 'Programa ou aparelho desconhecido'],
    [undefined, 'Aparelho não identificado'],
  ])('reconhece %s', (agent, expected) => expect(describeDevice(agent)).toBe(expected));
});

describe('Alertas', () => {
  it('uso normal não gera alerta', async () => {
    const user = await createAccount('normal');
    await login(user.email, 'Senha-Errada-1', '21.0.0.1').expect(401);
    const agent = request.agent(app);
    for (let i = 0; i < 3; i += 1) {
      const res = await agent.post('/api/auth/login').set('X-Forwarded-For', `21.0.0.${i + 1}`).set('User-Agent', CHROME).send({ email: user.email, password: PASSWORD });
      expect(res.body.user.id).toBe(user.id);
    }
    await securityAlertService.idle();
    expect(await inbox(user.id)).toHaveLength(0);
    expect(mails).not.toHaveBeenCalled();
  });

  it('login depois de 5 erros avisa o dono e o super admin, uma vez por hora', async () => {
    const user = await createAccount('vitima');
    for (let i = 0; i < 5; i += 1) await login(user.email, 'Senha-Errada-1', '22.0.0.1');
    await enter(user.email, '22.0.0.1');
    await enter(user.email, '22.0.0.1');
    expect(await alertsOf('login_after_failures')).toHaveLength(1);
    const [notice] = await inbox(user.id);
    expect(notice).toMatchObject({ level: 'critical' });
    expect(notice.message).toContain('troque sua senha');
    expect(alertMails().map((m) => m.to).sort()).toEqual(['admin@fotoqr.com', user.email]);
  });

  it('10 erros na mesma conta, de endereços diferentes, avisam só o super admin e sem e-mail', async () => {
    const user = await createAccount('alvo');
    for (let i = 0; i < 12; i += 1) await login(user.email, 'Senha-Errada-1', `23.0.0.${i + 1}`);
    const alerts = await alertsOf('password_guessing');
    expect(alerts.filter((a) => a.description!.includes(user.email))).toHaveLength(1);
    expect(await inbox(user.id)).toHaveLength(0);
    expect(mails).not.toHaveBeenCalled();
  });

  it('5 erros na conta do super admin já avisam por e-mail', async () => {
    for (let i = 0; i < 5; i += 1) await login('admin@fotoqr.com', 'Senha-Errada-1', `24.0.0.${i + 1}`);
    const [alert] = await alertsOf('password_guessing');
    expect(alert.metadata).toMatchObject({ level: 'critical' });
    expect(mails).toHaveBeenCalledTimes(1);
  });

  it('um endereço testando 5 contas', async () => {
    for (let i = 0; i < 5; i += 1) await login(`lista${i}@example.com`, 'Senha-Errada-1', '25.0.0.1');
    const [alert] = await alertsOf('many_accounts');
    expect(alert.description).toContain('25.0.0.1');
    expect(alert.actorEmail).toBeNull();
  });

  it('aparelho novo avisa o dono; o primeiro acesso e o aparelho conhecido, não', async () => {
    const user = await createAccount('aparelho');
    await login(user.email, PASSWORD, '26.0.0.1').expect(200);
    await securityAlertService.idle();
    expect(await inbox(user.id)).toHaveLength(0);
    await enter(user.email, '26.0.0.1', IPHONE);
    await enter(user.email, '26.0.0.2', IPHONE);
    await securityAlertService.idle();
    const notices = await inbox(user.id);
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toContain('Safari no iPhone');
    // By e-mail the owner already got the PIN
    expect(alertMails()).toHaveLength(0);
  });

  it('senha certa com 3 códigos errados avisa que a senha pode ter vazado', async () => {
    const user = await createAccount('codigo');
    const [row] = await db.select().from(users).where(eq(users.id, user.id));
    const challengeToken = twoFactorService.createChallenge(row);
    const failing = vi.spyOn(twoFactorService, 'completeLogin').mockImplementation(async () => {
      const { HttpError } = await import('../src/utils/httpError.js');
      throw new HttpError('Código inválido.', 400);
    });
    for (let i = 0; i < 3; i += 1) await request(app).post('/api/auth/2fa/login').send({ challengeToken, code: '000000' }).expect(400);
    failing.mockRestore();
    expect(await alertsOf('wrong_codes')).toHaveLength(1);
    expect((await inbox(user.id))[0].title).toBe('Alguém pode saber a sua senha');
  });

  it('troca de senha avisa o dono da conta', async () => {
    const user = await createAccount('troca');
    await request(app).put('/api/auth/profile/password').set('Authorization', `Bearer ${user.token}`)
      .send({ currentPassword: PASSWORD, newPassword: 'Violino-Janela-42' }).expect(200);
    await securityAlertService.idle();
    expect(mails.mock.calls.map(([m]) => m.to)).toEqual([user.email]);
  });

  it('conta comum insistindo na área de super admin', async () => {
    const user = await createAccount('curioso');
    for (let i = 0; i < 5; i += 1) await request(app).get('/api/admin/users').set('Authorization', `Bearer ${user.token}`).expect(403);
    expect(await alertsOf('admin_probing')).toHaveLength(1);
  });

  it('nome com HTML não entra como código no e-mail', async () => {
    const [user] = await db.insert(users).values({ name: '<img src=x>', email: 'html@example.com', passwordHash: hash }).returning();
    await planService.provisionWorkspaceForUser(user.id, 'x', 'personal');
    await login(user.email, PASSWORD, '27.0.0.1').expect(200);
    await login(user.email, PASSWORD, '27.0.0.1', IPHONE).expect(200);
    await securityAlertService.idle();
    expect(mails.mock.calls[0][0].html).not.toContain('<img');
  });

  it('falha no alerta não impede o login', async () => {
    const user = await createAccount('resiliente');
    for (let i = 0; i < 5; i += 1) await login(user.email, 'Senha-Errada-1', '28.0.0.1');
    mails.mockResolvedValueOnce('pin').mockRejectedValue(new Error('sem e-mail'));
    await enter(user.email, '28.0.0.1');
    await securityAlertService.idle();
    mails.mockResolvedValue('ok');
    expect(await inbox(user.id)).toHaveLength(1);
  });
});

describe('Consulta do super admin', () => {
  const get = (url: string, token: string) => request(app).get(url).set('Authorization', `Bearer ${token}`);

  it('filtra acessos e alertas e resume as últimas 24 horas', async () => {
    const alerts = await get('/api/admin/audit-logs?category=alerts', admin.token).expect(200);
    expect(alerts.body.data.total).toBeGreaterThan(5);
    expect(alerts.body.data.items.every((i: { action: string }) => i.action === 'SECURITY_ALERT')).toBe(true);
    const access = await get('/api/admin/audit-logs?category=access', admin.token).expect(200);
    expect(access.body.data.items.some((i: { action: string }) => i.action === 'SECURITY_ALERT')).toBe(false);
    const summary = await get('/api/admin/access-summary', admin.token).expect(200);
    expect(summary.body.data.logins).toBeGreaterThan(5);
    expect(summary.body.data.refused).toBeGreaterThan(20);
    expect(summary.body.data.alerts).toBe(alerts.body.data.total);
  });

  it('é só para super admin', async () => {
    const user = await createAccount('comum');
    await get('/api/admin/access-summary', user.token).expect(403);
  });
});

import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { db } from '../src/config/database.js';
import { env } from '../src/config/env.js';
import { userRecoveryCodes, users, userTwoFactor } from '../src/models/schema.js';
import { recordAudit } from '../src/services/audit.service.js';
import { planService } from '../src/services/plan.service.js';
import { ensureSchema } from '../src/config/ensureSchema.js';
import { base32Encode, currentStep, matchTotpStep, totpCode } from '../src/utils/totp.js';

// In-memory database: nothing here reaches DATABASE_URL
vi.mock('../src/config/database.js', async () => (await import('./helpers/memoryDatabase.js')).createMemoryDatabase());

const app = createApp();
const PASSWORD = 'Xk9!vbTq#22pL';
const SUPER_EMAIL = 'admin@fotoqr.com';
type Method = 'get' | 'post' | 'put' | 'patch';

let requests = 0;
const call = (method: Method, url: string, cookie?: string) => {
  requests += 1;
  const req = request(app)[method](url).set('X-Forwarded-For', `10.0.${requests >> 8}.${requests & 255}`);
  return cookie ? req.set('Cookie', cookie) : req;
};
const sessionOf = (res: request.Response): string | undefined =>
  ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('fotoqr_token='))?.split(';')[0];
const login = (email: string, password = PASSWORD) => call('post', '/api/auth/login').send({ email, password });

let users_ = 0;
async function createUser(email = `pessoa${(users_ += 1)}@example.com`): Promise<string> {
  const [user] = await db.insert(users).values({ name: 'Pessoa', email, passwordHash }).returning();
  await planService.provisionWorkspaceForUser(user.id, user.name, 'personal', undefined, 'personal_free');
  return email;
}
/** A code of the current step. Forgets the last one used, as if 30 seconds had gone by. */
async function nextCode(secret: string): Promise<string> {
  await db.update(userTwoFactor).set({ lastUsedStep: null }).where(eq(userTwoFactor.secret, secret));
  return totpCode(secret, currentStep());
}
async function activate(email: string) {
  const cookie = sessionOf(await login(email))!;
  const setup = await call('post', '/api/auth/2fa/setup', cookie).send({ password: PASSWORD }).expect(200);
  const { secret, otpauthUrl } = setup.body.data as { secret: string; otpauthUrl: string };
  const enabled = await call('post', '/api/auth/2fa/enable', cookie).send({ code: totpCode(secret, currentStep()) }).expect(200);
  return { oldCookie: cookie, cookie: sessionOf(enabled)!, secret, otpauthUrl, recoveryCodes: enabled.body.data.recoveryCodes as string[] };
}
const challenge = async (email: string): Promise<string> => (await login(email)).body.challengeToken;
const secondStep = (challengeToken: string, code: unknown) => call('post', '/api/auth/2fa/login').send({ challengeToken, code });

let passwordHash: string;
beforeAll(async () => {
  passwordHash = await bcrypt.hash(PASSWORD, 4);
  await ensureSchema();
}, 60_000);
beforeEach(async () => {
  // The secret is looked up by value above, so these tests run with the column in plain text
  env.DATA_ENCRYPTION_KEY = undefined;
});

describe('TOTP', () => {
  it('gera os códigos dos exemplos da RFC 6238', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']] as const) {
      expect(totpCode(secret, currentStep(seconds * 1000))).toBe(code);
    }
  });

  it('aceita um passo de diferença e recusa dois', () => {
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    const now = 1_700_000_000_000;
    const step = currentStep(now);
    for (const offset of [-1, 0, 1]) expect(matchTotpStep(secret, totpCode(secret, step + offset), now)).toBe(step + offset);
    for (const offset of [-2, 2]) expect(matchTotpStep(secret, totpCode(secret, step + offset), now)).toBeNull();
  });
});

describe('Ativação', () => {
  it('exige a senha e um código correto; até lá o login não muda', async () => {
    const email = await createUser();
    const cookie = sessionOf(await login(email))!;
    expect((await call('post', '/api/auth/2fa/setup', cookie).send({ password: 'errada123' })).status).toBe(400);
    const setup = await call('post', '/api/auth/2fa/setup', cookie).send({ password: PASSWORD });
    expect(setup.headers['cache-control']).toBe('no-store');
    expect(setup.body.data.otpauthUrl).toContain(`secret=${setup.body.data.secret}`);
    expect((await call('post', '/api/auth/2fa/enable', cookie).send({ code: '000000' })).status).toBe(400);
    expect(sessionOf(await login(email))).toBeTruthy();
    expect((await call('get', '/api/auth/2fa', cookie)).body.data).toEqual({ enabled: false, required: false, recoveryCodesLeft: 0 });
  });

  it('entrega 10 códigos de recuperação, guarda só o hash e encerra as outras sessões', async () => {
    const email = await createUser();
    const { oldCookie, cookie, recoveryCodes, secret } = await activate(email);
    expect(new Set(recoveryCodes).size).toBe(10);
    const stored = JSON.stringify(await db.select().from(userRecoveryCodes));
    for (const code of recoveryCodes) expect(stored).not.toContain(code);
    expect((await call('get', '/api/plans/me', oldCookie)).status).toBe(401);
    expect((await call('get', '/api/plans/me', cookie)).status).toBe(200);
    expect((await call('get', '/api/auth/2fa', cookie)).body.data).toEqual({ enabled: true, required: false, recoveryCodesLeft: 10 });

    // Not even with the password can an open session replace the secret
    expect((await call('post', '/api/auth/2fa/setup', cookie).send({ password: PASSWORD })).status).toBe(409);
    expect((await db.select().from(userTwoFactor).where(eq(userTwoFactor.secret, secret))).length).toBe(1);
  });

  it('exige sessão', async () => {
    for (const path of ['setup', 'enable', 'disable', 'recovery-codes']) {
      expect((await call('post', `/api/auth/2fa/${path}`).send({ password: PASSWORD })).status).toBe(401);
    }
  });
});

describe('Login em duas etapas', () => {
  it('a senha sozinha não abre sessão; o código abre', async () => {
    const email = await createUser();
    const { secret } = await activate(email);
    const first = await login(email);
    expect(first.status).toBe(200);
    expect(sessionOf(first)).toBeUndefined();
    expect(first.body).toEqual({ success: true, twoFactorRequired: true, challengeToken: expect.any(String) });

    const second = await secondStep(first.body.challengeToken, await nextCode(secret));
    expect(second.status).toBe(200);
    expect(second.body.user.email).toBe(email);
    expect((await call('get', '/api/plans/me', sessionOf(second))).status).toBe(200);
  });

  it('com a senha errada não informa que há segunda etapa', async () => {
    const email = await createUser();
    await activate(email);
    const res = await login(email, 'errada123');
    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).not.toMatch(/twoFactor|challenge/);
  });

  it('o comprovante da primeira etapa não vale como sessão, nem uma sessão como comprovante', async () => {
    const email = await createUser();
    const { cookie, secret } = await activate(email);
    const token = await challenge(email);
    expect((await call('get', '/api/plans/me', `fotoqr_token=${token}`)).status).toBe(401);
    expect((await request(app).get('/api/plans/me').set('Authorization', `Bearer ${token}`)).status).toBe(401);
    for (const forged of [cookie.split('=')[1], jwt.sign({ id: 1, tv: 0 }, env.JWT_SECRET), 'x', undefined, { a: 1 }]) {
      expect((await secondStep(forged as string, await nextCode(secret))).status).toBe(401);
    }
  });

  it('um código não serve duas vezes, nem em paralelo', async () => {
    const email = await createUser();
    const { secret } = await activate(email);
    const token = await challenge(email);
    const code = await nextCode(secret);
    const results = await Promise.all(Array.from({ length: 5 }, () => secondStep(token, code)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400, 400, 400]);
  });

  it('código de recuperação funciona uma vez, com ou sem traços', async () => {
    const email = await createUser();
    const { recoveryCodes } = await activate(email);
    const token = await challenge(email);
    const res = await secondStep(token, recoveryCodes[0].toLowerCase().replace(/-/g, ' '));
    expect(res.status).toBe(200);
    expect((await secondStep(token, recoveryCodes[0])).status).toBe(400);
    expect((await call('get', '/api/auth/2fa', sessionOf(res))).body.data.recoveryCodesLeft).toBe(9);
  });

  it('código de outra pessoa não serve', async () => {
    const other = await activate(await createUser());
    const email = await createUser();
    await activate(email);
    const token = await challenge(email);
    expect((await secondStep(token, other.recoveryCodes[0])).status).toBe(400);
    expect((await secondStep(token, await nextCode(other.secret))).status).toBe(400);
  });

  it('trava depois de 10 códigos errados, mesmo trocando de IP e refazendo a senha', async () => {
    const email = await createUser();
    const { secret } = await activate(email);
    for (let i = 0; i < 10; i++) expect((await secondStep(await challenge(email), '000000')).status).toBe(400);
    expect((await secondStep(await challenge(email), await nextCode(secret))).status).toBe(429);
    expect(vi.mocked(recordAudit)).toHaveBeenCalledWith(expect.objectContaining({ action: 'AUTH_2FA_FAILED' }));
  });

  it.each([
    ['troca de senha', { tokenVersion: 99 }],
    ['desativação da conta', { isActive: false }],
  ])('%s cancela uma tentativa em andamento', async (_label, change) => {
    const email = await createUser();
    const { secret } = await activate(email);
    const token = await challenge(email);
    await db.update(users).set(change).where(eq(users.email, email));
    expect((await secondStep(token, await nextCode(secret))).status).toBe(401);
  });
});

describe('Gerenciamento', () => {
  it('trocar senha ou nome mantém a sessão verificada', async () => {
    const { cookie } = await activate(await createUser());
    const renamed = await call('patch', '/api/auth/profile', cookie).send({ name: 'Novo Nome' });
    const changed = await call('put', '/api/auth/profile/password', sessionOf(renamed)).send({ currentPassword: PASSWORD, newPassword: 'Outra!Senha9x' });
    expect((jwt.decode(sessionOf(changed)!.split('=')[1]) as { mfa?: boolean }).mfa).toBe(true);
  });

  it('desativar exige senha e código; depois o login volta a ter uma etapa', async () => {
    const email = await createUser();
    const { cookie, secret } = await activate(email);
    const disable = async (body: object) => (await call('post', '/api/auth/2fa/disable', cookie).send(body)).status;
    expect(await disable({ password: PASSWORD })).toBe(400);
    expect(await disable({ password: 'errada123', code: await nextCode(secret) })).toBe(400);
    expect(await disable({ password: PASSWORD, code: await nextCode(secret) })).toBe(200);
    expect(sessionOf(await login(email))).toBeTruthy();
  });

  it('novos códigos de recuperação invalidam os antigos', async () => {
    const email = await createUser();
    const { cookie, secret, recoveryCodes } = await activate(email);
    const res = await call('post', '/api/auth/2fa/recovery-codes', cookie).send({ password: PASSWORD, code: await nextCode(secret) });
    expect(res.body.data.recoveryCodes).toHaveLength(10);
    const token = await challenge(email);
    expect((await secondStep(token, recoveryCodes[1])).status).toBe(400);
    expect((await secondStep(token, res.body.data.recoveryCodes[1])).status).toBe(200);
  });

  it('o segredo é criptografado quando há chave, e o login continua funcionando', async () => {
    env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
    const email = await createUser();
    const { secret, recoveryCodes } = await activate(email);
    const { rows } = await db.execute('SELECT secret FROM user_two_factor ORDER BY id DESC LIMIT 1');
    expect(rows[0].secret).toMatch(/^enc:v1:/);
    const token = await challenge(email);
    const later = totpCode(secret, currentStep() + 1);
    expect((await secondStep(token, later)).status).toBe(200);
    expect((await secondStep(token, recoveryCodes[0])).status).toBe(200);
  });
});

describe('Super admin', () => {
  it('sem a segunda etapa só consegue ativá-la', async () => {
    await createUser(SUPER_EMAIL);
    const cookie = sessionOf(await login(SUPER_EMAIL))!;
    const me = await call('get', '/api/auth/me', cookie);
    expect(me.body.user).toMatchObject({ email: SUPER_EMAIL, twoFactorSetupRequired: true });
    for (const path of ['/api/admin/users', '/api/events', '/api/plans/me', '/api/notifications', '/api/admin/audit-logs']) {
      const res = await call('get', path, cookie);
      expect([path, res.status, res.body.code]).toEqual([path, 403, 'TWO_FACTOR_SETUP_REQUIRED']);
    }
    expect((await call('patch', '/api/auth/profile', cookie).send({ name: 'Outro' })).status).toBe(403);

    const { cookie: verified, secret } = await activate(SUPER_EMAIL);
    expect((await call('get', '/api/admin/users', verified)).status).toBe(200);
    expect((await call('get', '/api/auth/me', verified)).body.user.twoFactorSetupRequired).toBe(false);
    expect((await call('get', '/api/admin/users', cookie)).status).toBe(401);

    const res = await call('post', '/api/auth/2fa/disable', verified).send({ password: PASSWORD, code: await nextCode(secret) });
    expect(res.status).toBe(403);
    expect((await login(SUPER_EMAIL)).body.twoFactorRequired).toBe(true);
  });
});

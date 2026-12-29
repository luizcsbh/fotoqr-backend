import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { eq, sql } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { ensureSchema } from '../src/config/ensureSchema.js';
import { db } from '../src/config/database.js';
import { env } from '../src/config/env.js';
import { passwordResetTokens, users } from '../src/models/schema.js';
import { recordAudit } from '../src/services/audit.service.js';
import { resetPasswordWithToken } from '../src/services/auth.service.js';
import { planService } from '../src/services/plan.service.js';
import { clearGoogleKeyCache } from '../src/utils/googleToken.js';
import { currentStep, totpCode } from '../src/utils/totp.js';

// In-memory database: nothing here reaches DATABASE_URL
vi.mock('../src/config/database.js', async () => (await import('./helpers/memoryDatabase.js')).createMemoryDatabase());

const CLIENT_ID = 'teste.apps.googleusercontent.com';
const PASSWORD = 'Xk9!vbTq#22pL';
const app = createApp();
const google = generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });
const fetchKeys = vi.fn(async () => Response.json({ keys: [{ ...google.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] }));

let requests = 0;
const call = (method: 'get' | 'post', url: string, cookie?: string) => {
  requests += 1;
  const req = request(app)[method](url).set('X-Forwarded-For', `10.1.${requests >> 8}.${requests & 255}`);
  return cookie ? req.set('Cookie', cookie) : req;
};
const sessionOf = (res: request.Response): string | undefined =>
  ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('fotoqr_token='))?.split(';')[0];

let people = 0;
const newPerson = () => ({ sub: `google-${(people += 1)}`, email: `pessoa${people}@gmail.com` });
type Claims = Record<string, unknown>;
const credentialOf = (claims: Claims, options: jwt.SignOptions = {}, key = google.privateKey) =>
  jwt.sign({ email_verified: true, name: 'Pessoa Teste', ...claims }, key, {
    algorithm: 'RS256', keyid: 'k1', audience: CLIENT_ID, issuer: 'https://accounts.google.com', expiresIn: '1h', ...options,
  });
const signIn = (claims: Claims, signup?: object) => call('post', '/api/auth/google').send({ credential: credentialOf(claims), signup });
const SIGNUP = { accountType: 'personal', planSlug: 'personal_free' };
const loginWith = (email: string, password = PASSWORD) => call('post', '/api/auth/login').send({ email, password });
const link = (cookie: string, claims: Claims, password = PASSWORD) =>
  call('post', '/api/auth/google/link', cookie).send({ password, credential: credentialOf(claims) });
const unlink = (cookie: string, password = PASSWORD) => call('post', '/api/auth/google/unlink', cookie).send({ password });
const findUser = async (email: string) => (await db.select().from(users).where(eq(users.email, email)))[0];

let passwordHash: string;
async function createPasswordUser(email: string) {
  const [user] = await db.insert(users).values({ name: 'Pessoa', email, passwordHash }).returning();
  await planService.provisionWorkspaceForUser(user.id, user.name, 'personal', undefined, 'personal_free');
  return { user, cookie: sessionOf(await loginWith(email))! };
}

beforeAll(async () => {
  passwordHash = await bcrypt.hash(PASSWORD, 4);
  await ensureSchema();
}, 60_000);
beforeEach(() => {
  env.GOOGLE_CLIENT_ID = CLIENT_ID;
  clearGoogleKeyCache();
  fetchKeys.mockClear();
  vi.stubGlobal('fetch', fetchKeys);
  vi.mocked(recordAudit).mockClear();
});
afterAll(() => {
  vi.unstubAllGlobals();
});

describe('Credencial do Google', () => {
  it('recusa assinatura, destinatário, emissor e validade errados', async () => {
    const person = newPerson();
    const bad = [
      credentialOf(person, {}, stranger.privateKey),
      credentialOf(person, { audience: 'outro-site' }),
      credentialOf(person, { issuer: 'https://exemplo.com' }),
      credentialOf(person, { expiresIn: '-5m' }),
      credentialOf(person, { keyid: 'desconhecida' }),
      jwt.sign({ ...person, email_verified: true }, 'segredo', { audience: CLIENT_ID, issuer: 'https://accounts.google.com', keyid: 'k1' }),
      'lixo',
      undefined,
      { a: 1 },
    ];
    for (const credential of bad) {
      const res = await call('post', '/api/auth/google').send({ credential, signup: SIGNUP });
      expect(res.status).toBe(401);
      expect(sessionOf(res)).toBeUndefined();
    }
    expect(await findUser(person.email)).toBeUndefined();
    // Keys are cached, and an unknown key id does not cause a new download each time
    expect(fetchKeys).toHaveBeenCalledTimes(1);
  });

  it('recusa e-mail não confirmado no Google', async () => {
    expect((await signIn({ ...newPerson(), email_verified: false }, SIGNUP)).status).toBe(403);
  });

  it('fica desligado sem GOOGLE_CLIENT_ID', async () => {
    expect((await call('get', '/api/auth/google/config')).body.data).toEqual({ clientId: CLIENT_ID });
    env.GOOGLE_CLIENT_ID = undefined;
    expect((await call('get', '/api/auth/google/config')).body.data).toEqual({ clientId: null });
    expect((await signIn(newPerson(), SIGNUP)).status).toBe(503);
  });

  it('avisa quando o Google está fora do ar', async () => {
    fetchKeys.mockRejectedValueOnce(new Error('rede'));
    expect((await signIn(newPerson())).status).toBe(503);
  });
});

describe('Cadastro e login', () => {
  it('só cria a conta no cadastro e depois entra pelo id do Google, mesmo com outro e-mail', async () => {
    const person = newPerson();
    const unknown = await signIn(person);
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('GOOGLE_ACCOUNT_NOT_FOUND');

    const created = await signIn(person, SIGNUP);
    expect(created.status).toBe(201);
    expect(created.body.user).toMatchObject({ email: person.email, name: 'Pessoa Teste', plan: { slug: 'personal_free' } });
    expect(JSON.stringify(created.body)).not.toContain(person.sub);
    expect((await call('get', '/api/auth/google', sessionOf(created))).body.data).toEqual({ linked: true, email: person.email, hasPassword: false });

    const again = await signIn({ sub: person.sub, email: 'mudou@gmail.com' });
    expect(again.status).toBe(200);
    expect(again.body.user.id).toBe(created.body.user.id);
  });

  it('não ativa plano pago nem cria conta de super admin', async () => {
    expect((await signIn(newPerson(), { accountType: 'company', planSlug: 'company_pro' })).status).toBe(402);
    expect((await signIn({ sub: 'google-admin', email: 'admin@fotoqr.com' }, SIGNUP)).status).toBe(403);
    expect(await findUser('admin@fotoqr.com')).toBeUndefined();
  });

  it('não entra sozinho em uma conta com senha que tem o mesmo e-mail', async () => {
    const person = newPerson();
    const { user } = await createPasswordUser(person.email);
    for (const signup of [undefined, SIGNUP]) {
      const res = await signIn(person, signup);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('GOOGLE_LINK_REQUIRED');
      expect(sessionOf(res)).toBeUndefined();
    }
    expect((await findUser(person.email)).googleId).toBeNull();
    expect((await findUser(person.email)).id).toBe(user.id);
  });

  it('impede um segundo cadastro com o e-mail, na API e no banco', async () => {
    const person = newPerson();
    await signIn(person, SIGNUP).expect(201);
    const res = await call('post', '/api/auth/register').send({ name: 'Outra', email: person.email, password: PASSWORD });
    expect(res.status).toBe(409);
    await expect(db.insert(users).values({ name: 'X', email: person.email.toUpperCase(), passwordHash })).rejects.toThrow();
  });

  it('recusa conta desativada', async () => {
    const person = newPerson();
    await signIn(person, SIGNUP).expect(201);
    await db.update(users).set({ isActive: false }).where(eq(users.email, person.email));
    const res = await signIn(person);
    expect(res.status).toBe(403);
    expect(sessionOf(res)).toBeUndefined();
  });

  it('continua pedindo a verificação em duas etapas', async () => {
    const person = newPerson();
    const { cookie } = await createPasswordUser(person.email);
    await link(cookie, person).expect(200);
    const setup = await call('post', '/api/auth/2fa/setup', cookie).send({ password: PASSWORD }).expect(200);
    const { secret } = setup.body.data;
    await call('post', '/api/auth/2fa/enable', cookie).send({ code: totpCode(secret, currentStep()) }).expect(200);

    const first = await signIn(person);
    expect(first.body.twoFactorRequired).toBe(true);
    expect(sessionOf(first)).toBeUndefined();
    await db.execute(sql`update user_two_factor set last_used_step = null`);
    const second = await call('post', '/api/auth/2fa/login').send({ challengeToken: first.body.challengeToken, code: totpCode(secret, currentStep()) });
    expect(second.status).toBe(200);
    expect(sessionOf(second)).toBeTruthy();
  });
});

describe('Vincular e desvincular', () => {
  it('exige sessão e senha', async () => {
    expect((await call('get', '/api/auth/google')).status).toBe(401);
    expect((await call('post', '/api/auth/google/unlink').send({ password: PASSWORD })).status).toBe(401);
    const person = newPerson();
    const { cookie } = await createPasswordUser(person.email);
    expect((await link(cookie, person, 'errada')).status).toBe(400);
    await link(cookie, person).expect(200);
    expect((await unlink(cookie, 'errada')).status).toBe(400);
    expect((await findUser(person.email)).googleId).toBe(person.sub);
  });

  it('desvincula, encerra as outras sessões e o Google deixa de abrir a conta', async () => {
    const person = newPerson();
    const { cookie } = await createPasswordUser(person.email);
    await link(cookie, person).expect(200);
    const other = sessionOf(await signIn(person))!;

    const res = await unlink(cookie);
    expect(res.status).toBe(200);
    expect((await call('get', '/api/auth/google', other)).status).toBe(401);
    expect((await call('get', '/api/auth/google', sessionOf(res))).body.data).toEqual({ linked: false, email: null, hasPassword: true });
    expect((await signIn(person)).status).toBe(409);
    expect((await loginWith(person.email)).status).toBe(200);
    expect(vi.mocked(recordAudit).mock.calls.map(([entry]) => entry.action)).toEqual(expect.arrayContaining(['GOOGLE_LINK', 'GOOGLE_UNLINK']));
    expect((await unlink(sessionOf(res)!)).status).toBe(409);
  });

  it('uma conta Google abre só uma conta, e cada conta tem só um Google', async () => {
    const person = newPerson();
    const first = await createPasswordUser(person.email);
    const second = await createPasswordUser(newPerson().email);
    await link(first.cookie, person).expect(200);
    expect((await link(second.cookie, person)).status).toBe(409);
    expect((await link(first.cookie, newPerson())).status).toBe(409);
  });

  it('sem senha, só desvincula depois de criar uma', async () => {
    const person = newPerson();
    const cookie = sessionOf(await signIn(person, SIGNUP))!;
    const refused = await unlink(cookie);
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('PASSWORD_NOT_SET');

    const user = await findUser(person.email);
    const token = 'a'.repeat(96);
    await db.insert(passwordResetTokens).values({ userId: user.id, tokenHash: await bcrypt.hash(token, 4), expiresAt: new Date(Date.now() + 60_000) });
    await resetPasswordWithToken(person.email, token, PASSWORD);
    // Same e-mail: the Google account stays linked
    const fresh = sessionOf(await signIn(person))!;
    expect((await unlink(fresh)).status).toBe(200);
    expect((await loginWith(person.email)).status).toBe(200);
  });

  it('redefinir a senha por e-mail remove um Google de outro e-mail', async () => {
    const owner = newPerson();
    const intruder = newPerson();
    const { user, cookie } = await createPasswordUser(owner.email);
    await link(cookie, intruder).expect(200);
    const token = 'b'.repeat(96);
    await db.insert(passwordResetTokens).values({ userId: user.id, tokenHash: await bcrypt.hash(token, 4), expiresAt: new Date(Date.now() + 60_000) });
    await resetPasswordWithToken(owner.email, token, 'Nq7$wmZr!84kT');
    expect((await signIn(intruder)).status).toBe(404);
    expect(await findUser(owner.email)).toMatchObject({ googleId: null, googleEmail: null });
  });
});

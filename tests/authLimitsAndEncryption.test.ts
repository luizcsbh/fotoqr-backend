import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { randomBytes } from 'node:crypto';
import { DrizzleQueryError, eq, sql } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { db } from '../src/config/database.js';
import { env } from '../src/config/env.js';
import { eventMessages, eventSurveyLinks, events, organizations, users } from '../src/models/schema.js';
import { generateJWT } from '../src/services/auth.service.js';
import { planService } from '../src/services/plan.service.js';
import { deliveryService } from '../src/services/delivery.service.js';
import { assertEncryptionKeyMatches, convertStoredData } from '../src/services/dataEncryption.service.js';
import { decrypt, encrypt, encryptSearchable } from '../src/utils/encryption.js';
import { sanitizeLog } from '../src/utils/logger.js';
import { ensureSchema } from '../src/config/ensureSchema.js';

// In-memory database: nothing here reaches DATABASE_URL
vi.mock('../src/config/database.js', async () => (await import('./helpers/memoryDatabase.js')).createMemoryDatabase());

const app = createApp();
const PASSWORD = 'Xk9!vbTq#22pL';

type Method = 'get' | 'post' | 'put' | 'patch';
const call = (method: Method, url: string, ip: string, token?: string) => {
  const req = request(app)[method](url).set('X-Forwarded-For', ip);
  return token ? req.set('Authorization', `Bearer ${token}`) : req;
};
const register = (email: string, ip: string) =>
  call('post', '/api/auth/register', ip).send({ name: 'Pessoa', email, password: PASSWORD, accountType: 'personal' });
const login = (email: string, password: string, ip: string) =>
  call('post', '/api/auth/login', ip).send({ email, password });

let owner: string;
let eventId: number;
let eventUuid: string;

beforeAll(async () => {
  await ensureSchema();
  for (const [i, name] of ['ana', 'bia', 'caio', 'duda'].entries()) {
    await register(`${name}@example.com`, `10.1.0.${i}`).expect(201);
  }
  const [user] = await db.insert(users).values({ name: 'Dona', email: 'dona@example.com', passwordHash: 'x', accountType: 'company' }).returning();
  await planService.provisionWorkspaceForUser(user.id, 'Dona', 'company', 'Dona Ltda', 'company_pro');
  owner = generateJWT(user);
  const event = await call('post', '/api/events', '10.1.1.1', owner).send({ title: 'Festa', endDate: '2030-01-01' });
  eventId = event.body.data.id;
  eventUuid = event.body.data.uuid;
  await db.update(events).set({ enableMessageWall: true }).where(eq(events.id, eventId));
}, 60_000);

describe('Limite de tentativas', () => {
  it('erros de uma pessoa não bloqueiam as outras no mesmo IP', async () => {
    for (let i = 0; i < 10; i++) expect((await login('ana@example.com', 'errada123', '10.2.0.1')).status).toBe(401);
    expect((await login('ana@example.com', PASSWORD, '10.2.0.1')).status).toBe(429);
    expect((await login('bia@example.com', PASSWORD, '10.2.0.1')).status).toBe(200);
    // Upper case and blanks are the same account
    expect((await login(' ANA@example.com ', PASSWORD, '10.2.0.1')).status).toBe(429);
  }, 30_000);

  it('a mesma conta é bloqueada depois de 30 erros vindos de IPs diferentes', async () => {
    for (let i = 0; i < 30; i++) expect((await login('caio@example.com', 'errada123', `10.3.0.${i}`)).status).toBe(401);
    expect((await login('caio@example.com', PASSWORD, '10.3.1.1')).status).toBe(429);
  }, 60_000);

  it('logins corretos não gastam tentativas', async () => {
    for (let i = 0; i < 12; i++) expect((await login('bia@example.com', PASSWORD, '10.4.0.1')).status).toBe(200);
  }, 30_000);

  it('recuperação de senha envia no máximo 3 e-mails por hora, sem mudar a resposta', async () => {
    const sendMail = vi.spyOn(deliveryService, 'sendMail').mockResolvedValue(undefined as never);
    const answers = [];
    for (let i = 0; i < 6; i++) {
      answers.push(await call('post', '/api/auth/forgot-password', `10.5.0.${i}`).send({ email: 'duda@example.com' }));
    }
    answers.push(await call('post', '/api/auth/forgot-password', '10.5.0.9').send({ email: 'ninguem@example.com' }));
    for (const res of answers) {
      expect(res.status).toBe(200);
      expect(res.body).toEqual(answers[0].body);
    }
    await vi.waitFor(() => expect(sendMail).toHaveBeenCalledTimes(3));
    sendMail.mockRestore();
  });

  it('troca de senha aceita 10 erros por pessoa', async () => {
    const [user] = await db.select().from(users).where(eq(users.email, 'bia@example.com'));
    const token = generateJWT(user);
    const change = (i: number) =>
      call('put', '/api/auth/profile/password', `10.6.0.${i}`, token).send({ currentPassword: 'errada123', newPassword: 'Nova!Senha9x' });
    for (let i = 0; i < 10; i++) expect((await change(i)).status).toBe(400);
    expect((await change(11)).status).toBe(429);
  }, 30_000);
});

describe('IP do visitante atrás do Netlify', () => {
  const SECRET = 'segredo-do-netlify-para-os-testes-123456';
  const remaining = async (visitor: string, signature?: string) => {
    const req = call('get', '/api/plans', '10.7.0.1').set('X-Nf-Client-Connection-Ip', visitor);
    return Number((await (signature ? req.set('X-Nf-Sign', signature) : req)).headers['ratelimit-remaining']);
  };
  afterEach(() => {
    env.NETLIFY_SIGNATURE_SECRET = undefined;
  });

  it('com assinatura válida cada visitante tem o próprio limite', async () => {
    env.NETLIFY_SIGNATURE_SECRET = SECRET;
    const signature = jwt.sign({ iss: 'Netlify' }, SECRET, { expiresIn: 60 });
    const first = await remaining('203.0.113.1', signature);
    expect(await remaining('203.0.113.2', signature)).toBe(first);
    expect(await remaining('203.0.113.1', signature)).toBe(first - 1);
  });

  it.each([
    ['sem assinatura', undefined],
    ['com assinatura de outro segredo', jwt.sign({ iss: 'Netlify' }, 'outro')],
    ['com assinatura vencida', jwt.sign({ iss: 'Netlify' }, SECRET, { expiresIn: -10 })],
  ])('ignora o cabeçalho %s', async (_label, signature) => {
    env.NETLIFY_SIGNATURE_SECRET = SECRET;
    const first = await remaining('203.0.113.50', signature);
    expect(await remaining('203.0.113.51', signature)).toBe(first - 1);
  });
});

describe('Login não revela quem tem conta', () => {
  it('compara a senha mesmo quando o e-mail não existe', async () => {
    const elapsed = async (email: string, ip: string) => {
      const start = performance.now();
      const res = await login(email, 'errada123', ip);
      return { ms: performance.now() - start, body: res.body };
    };
    const existing = await elapsed('duda@example.com', '10.8.0.1');
    const missing = await elapsed('ninguem@example.com', '10.8.0.2');
    expect(missing.body.error).toBe(existing.body.error);
    // Without the comparison this answer took about 1% of the time
    expect(missing.ms).toBeGreaterThan(existing.ms * 0.3);
  });
});

describe('Log de erros do banco', () => {
  it('não grava os parâmetros nem os valores recusados', () => {
    const cause = Object.assign(new Error('Key (email)=(maria@priv.com) already exists.'), {
      severity: 'ERROR',
      code: '23505',
      detail: 'Key (email)=(maria@priv.com) already exists.',
      constraint: 'users_email_idx',
    });
    const error = new DrizzleQueryError('insert into "users" values ($1, $2)', ['maria@priv.com', '$2a$12$hash'], cause);
    for (const value of [error, cause]) {
      const logged = JSON.stringify(sanitizeLog({ error: value }));
      expect(logged).not.toMatch(/maria@priv|\$2a\$12/);
      expect(logged).toContain('23505');
      expect(logged).toContain('users_email_idx');
    }
  });

  it('mantém o motivo de uma falha de conexão', () => {
    const error = new DrizzleQueryError('select 1', [], Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    expect(JSON.stringify(sanitizeLog(error))).toContain('connect ECONNREFUSED');
  });
});

describe('Criptografia de dados sensíveis', () => {
  const KEY = randomBytes(32).toString('base64');
  const raw = async (table: string, column: string) =>
    (await db.execute(sql`SELECT ${sql.identifier(column)} AS value FROM ${sql.identifier(table)} WHERE ${sql.identifier(column)} IS NOT NULL ORDER BY id`))
      .rows.map((r) => r.value as string);
  const auth = (method: Method, url: string) => call(method, url, '10.9.0.1', owner);
  const createInvitation = async (name: string) => {
    const guest = await auth('post', `/api/events/${eventId}/guests`).send({ name, notes: `Alergia de ${name}` });
    const invitation = await auth('post', `/api/events/${eventId}/invitations`).send({ guestId: guest.body.data.id });
    expect(invitation.status).toBe(201);
    return invitation.body.data as { id: number; guestId: number; rawToken: string; tokenHash: string; entryCode: string };
  };
  const open = async (token: string) => (await call('get', `/api/invitations/public/${encodeURIComponent(token)}`, '10.9.0.2')).status;
  const checkin = async (token: string) => (await auth('post', '/api/checkin/validate').send({ eventId, token })).body.status;

  let old: Awaited<ReturnType<typeof createInvitation>>;
  let recent: Awaited<ReturnType<typeof createInvitation>>;

  it('sem chave, tudo continua em texto puro', async () => {
    old = await createInvitation('Antiga');
    await auth('patch', '/api/organizations/profile').send({ name: 'Dona Ltda', document: '52998224725' }).expect(200);
    expect(await raw('event_guests', 'notes')).toEqual(['Alergia de Antiga']);
    expect(await raw('event_invitations', 'entry_code')).toEqual([old.entryCode]);
  });

  it('com chave, os dados novos são criptografados e os antigos seguem funcionando', async () => {
    env.DATA_ENCRYPTION_KEY = KEY;
    recent = await createInvitation('Nova');
    await call('post', `/api/events/${eventUuid}/messages`, '10.9.0.3').send({ name: 'Joao', phone: '11999997777', message: 'oi' }).expect(201);

    expect((await raw('event_guests', 'notes'))[1]).toMatch(/^enc:v1:/);
    expect((await raw('event_messages', 'guest_phone'))[0]).toMatch(/^enc:v1:/);
    expect((await db.select().from(eventMessages))[0].guestPhone).toBe('5511999997777');
    for (const token of [old.rawToken, old.tokenHash, recent.rawToken, recent.tokenHash]) expect(await open(token)).toBe(200);
  });

  it('a conversão criptografa os antigos, sem invalidar links já enviados', async () => {
    const converted = await convertStoredData('encrypt');
    expect(converted).toMatchObject({ 'event_guests.notes': 1, 'event_invitations.token_hash': 1, 'organizations.document': 1 });
    expect(Object.values(await convertStoredData('encrypt')).every((n) => n === 0)).toBe(true);

    for (const [table, column] of [['event_guests', 'notes'], ['event_invitations', 'token_hash'], ['event_invitations', 'entry_code'], ['organizations', 'document']]) {
      for (const value of await raw(table, column)) expect(value).toMatch(/^enc:v1:/);
    }
    for (const token of [old.rawToken, old.tokenHash, recent.rawToken, recent.tokenHash]) expect(await open(token)).toBe(200);

    const guests = await auth('get', `/api/events/${eventId}/guests`);
    expect(guests.body.data.map((g: { notes: string }) => g.notes).sort()).toEqual(['Alergia de Antiga', 'Alergia de Nova']);
    const [org] = await db.select().from(organizations).where(eq(organizations.name, 'Dona Ltda'));
    expect(org.document).toBe('52998224725');
    const search = await auth('get', `/api/events/${eventId}/invitations?search=${old.entryCode.toLowerCase()}`);
    expect(search.body.data.map((i: { id: number }) => i.id)).toEqual([old.id]);
  });

  it('o que está no banco não serve como convite nem para o check-in', async () => {
    const stolen = [...(await raw('event_invitations', 'token_hash')), ...(await raw('event_invitations', 'entry_code'))];
    for (const value of stolen) {
      expect(await open(value)).toBe(404);
      expect(await checkin(value)).toBe('INVALIDO');
    }
  });

  it('check-in funciona pelo código, pelo link e pela URL', async () => {
    expect(await checkin(old.entryCode.toLowerCase())).toBe('VALIDO');
    expect(await checkin(`https://site/convite/${recent.tokenHash}`)).toBe('VALIDO');
    expect(await checkin(recent.rawToken)).toBe('JA_UTILIZADO');
  });

  it('pesquisa de satisfação abre pelo código e não pelo valor do banco', async () => {
    await db.insert(eventSurveyLinks).values({
      eventId,
      invitationId: old.id,
      guestId: old.guestId,
      tokenHash: old.entryCode,
      scheduledAt: new Date(),
      sentAt: new Date(),
      eligibilityOverride: true,
    });
    const [stored] = await raw('event_survey_links', 'token_hash');
    expect(stored).toMatch(/^enc:v1:/);
    const survey = (token: string) => call('get', `/api/satisfaction/public/${encodeURIComponent(token)}`, '10.9.0.4');
    expect((await survey(old.entryCode)).status).toBe(200);
    expect((await survey(stored)).status).toBe(404);
  });

  it('a auditoria não guarda o texto das observações', async () => {
    await auth('put', `/api/guests/${old.guestId}`).send({ notes: 'Segredo médico' }).expect(200);
    const logs = await db.execute(sql`SELECT metadata::text AS value FROM event_audit_logs WHERE action = 'GUEST_UPDATE'`);
    expect(logs.rows[0].value).toContain('[alterado]');
    expect(logs.rows[0].value).not.toContain('Segredo');
  });

  it('chave errada ou ausente é detectada e não altera nada', async () => {
    await expect(assertEncryptionKeyMatches()).resolves.toBeUndefined();
    const before = await raw('event_guests', 'notes');
    env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    await expect(assertEncryptionKeyMatches()).rejects.toThrow(/não é a que gravou/);
    await expect(convertStoredData('encrypt')).rejects.toThrow();
    env.DATA_ENCRYPTION_KEY = undefined;
    await expect(assertEncryptionKeyMatches()).rejects.toThrow(/ausente/);
    env.DATA_ENCRYPTION_KEY = KEY;
    expect(await raw('event_guests', 'notes')).toEqual(before);
  });

  it('a volta para texto puro recupera tudo', async () => {
    await convertStoredData('decrypt');
    env.DATA_ENCRYPTION_KEY = undefined;
    expect(await raw('event_invitations', 'entry_code')).toEqual([old.entryCode, recent.entryCode]);
    expect(await raw('organizations', 'document')).toEqual(['52998224725']);
    expect(await open(old.tokenHash)).toBe(200);
  });

  it('o mesmo texto só se repete nas colunas pesquisáveis; valor adulterado ou de outra coluna é recusado', () => {
    env.DATA_ENCRYPTION_KEY = KEY;
    expect(encrypt('a', 't.c')).not.toBe(encrypt('a', 't.c'));
    expect(encryptSearchable('a', 't.c')).toBe(encryptSearchable('a', 't.c'));
    expect(encryptSearchable('a', 't.c')).not.toBe(encryptSearchable('a', 't.d'));
    const value = encrypt('José ✓', 't.c');
    expect(decrypt(value, 't.c')).toBe('José ✓');
    expect(() => decrypt(value, 't.d')).toThrow();
    expect(() => decrypt(value.slice(0, -4) + 'AAA=', 't.c')).toThrow();
    env.DATA_ENCRYPTION_KEY = undefined;
  });
});

import { describe, it, expect, vi, beforeAll } from 'vitest';
import request from 'supertest';
import * as xlsx from 'xlsx';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { db } from '../src/config/database.js';
import { eventGuests, events, users } from '../src/models/schema.js';
import { generateJWT } from '../src/services/auth.service.js';
import { planService } from '../src/services/plan.service.js';
import { ensureSchema } from '../src/config/ensureSchema.js';

// In-memory database: nothing here reaches DATABASE_URL
vi.mock('../src/config/database.js', async () => (await import('./helpers/memoryDatabase.js')).createMemoryDatabase());

const app = createApp();
const END = '2030-01-02T03:00:00.000Z';

async function createAccount(name: string, accountType: 'personal' | 'company', email = `${name}@example.com`): Promise<string> {
  const [user] = await db.insert(users).values({ name, email, passwordHash: 'x', accountType }).returning();
  const plan = accountType === 'company' ? 'company_pro' : 'personal_free';
  await planService.provisionWorkspaceForUser(user.id, name, accountType, `${name} Ltda`, plan);
  return generateJWT(user, { mfa: true });
}

const call = (method: 'get' | 'post' | 'put' | 'patch', url: string, token: string) =>
  request(app)[method](url).set('Authorization', `Bearer ${token}`);

async function createEvent(token: string, body: object = {}) {
  const res = await call('post', '/api/events', token).send({ title: 'Festa', endDate: END, ...body });
  expect(res.status).toBe(201);
  return res.body.data;
}

const stored = async (id: number) => (await db.select().from(events).where(eq(events.id, id)))[0];

let superToken: string;
beforeAll(async () => {
  await ensureSchema();
  superToken = await createAccount('super', 'company', 'admin@fotoqr.com');
}, 60_000);

describe('Limites do plano ao editar o evento', () => {
  it.each(['/api/events', '/api/v1/events'])('PUT %s/:id não reativa um evento acima do limite', async (base) => {
    const token = await createAccount(`limite${base.length}`, 'personal');
    const first = await createEvent(token);
    await call('patch', `/api/events/${first.id}/toggle`, token).expect(200);
    const second = await createEvent(token); // the free plan allows a single active event

    for (const body of [{ isActive: true }, { is_active: true }]) {
      const res = await call('put', `${base}/${first.id}`, token).send(body);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('EVENT_LIMIT_EXCEEDED');
    }
    expect((await stored(first.id)).isActive).toBe(false);

    // Once there is room, the same edit is accepted and the usage counter follows it
    await call('put', `${base}/${second.id}`, token).send({ isActive: false }).expect(200);
    await call('put', `${base}/${first.id}`, token).send({ isActive: true }).expect(200);
    const me = await call('get', '/api/plans/me', token);
    expect(me.body.data.usage.activeEventsCount).toBe(1);
  });

  it('o formulário de edição continua salvando um evento já ativo no limite', async () => {
    const token = await createAccount('formulario', 'personal');
    const event = await createEvent(token);
    const body = { title: 'Novo nome', isActive: true, enableDjPlaylist: false };
    const res = await call('put', `/api/events/${event.id}`, token).send(body);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject(body);
  });

  it('playlist do DJ e mural exigem plano para ligar, não para manter ou desligar', async () => {
    const token = await createAccount('gratis', 'personal');
    const event = await createEvent(token);
    const attempts = [
      call('put', `/api/events/${event.id}`, token).send({ enableDjPlaylist: true }),
      call('put', `/api/v1/events/${event.id}`, token).send({ enable_dj_playlist: true }),
      call('patch', `/api/events/${event.id}/message-wall`, token).send({ enabled: true }),
      call('patch', `/api/events/${event.id}/message-wall`, token).send({}),
    ];
    for (const attempt of attempts) {
      const res = await attempt;
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FEATURE_NOT_IN_PLAN');
    }
    expect(await stored(event.id)).toMatchObject({ enableDjPlaylist: false, enableMessageWall: false });

    // Turned on before a downgrade
    await db.update(events).set({ enableDjPlaylist: true, enableMessageWall: true }).where(eq(events.id, event.id));
    await call('put', `/api/events/${event.id}`, token).send({ title: 'Outro', enableDjPlaylist: true }).expect(200);
    await call('put', `/api/events/${event.id}`, token).send({ enableDjPlaylist: false }).expect(200);
    await call('patch', `/api/events/${event.id}/message-wall`, token).send({ enabled: false }).expect(200);
    expect(await stored(event.id)).toMatchObject({ enableDjPlaylist: false, enableMessageWall: false });

    await call('put', `/api/events/${event.id}`, superToken).send({ enableDjPlaylist: true }).expect(200);
  });

  it('conta com o recurso no plano liga normalmente', async () => {
    const token = await createAccount('empresa', 'company');
    const event = await createEvent(token);
    await call('put', `/api/events/${event.id}`, token).send({ enableDjPlaylist: true }).expect(200);
    await call('patch', `/api/events/${event.id}/message-wall`, token).send({ enabled: true }).expect(200);
    expect(await stored(event.id)).toMatchObject({ enableDjPlaylist: true, enableMessageWall: true });
  });

  it.each([{ isActive: 'false' }, { enableDjPlaylist: 'false' }])('recusa %j (texto não é verdadeiro/falso)', async (body) => {
    const event = await createEvent(superToken);
    expect((await call('put', `/api/events/${event.id}`, superToken).send(body)).status).toBe(400);
  });
});

describe('Datas na criação do evento', () => {
  let token: string;
  beforeAll(async () => {
    token = await createAccount('datas', 'company');
  });

  it.each(['endDate', 'end_date', 'endAt', 'end_at'])('salva o término enviado em %s', async (field) => {
    const event = await createEvent(token, { endDate: undefined, [field]: END });
    expect((await stored(event.id)).endDate?.toISOString()).toBe(END);
  });

  it.each(['startDate', 'start_date', 'startAt', 'start_at'])('salva o início enviado em %s', async (field) => {
    const start = '2030-01-01T20:00:00.000Z';
    const event = await createEvent(token, { [field]: start });
    expect((await stored(event.id)).startDate?.toISOString()).toBe(start);
    const invalid = await call('post', '/api/events', token).send({ title: 'Festa', endDate: END, [field]: 'abc' });
    expect(invalid.status).toBe(400);
  });
});

describe('Relatório CSV não executa fórmulas', () => {
  const formulas = ['=HYPERLINK("http://x.com","clique")', '+SUM(1;2)', '-2+3+cmd|\' /C calc\'!A0', '@SUM(1)', '\t=1+1', '\r=1+1', ' =1+1', '\r\n=1+1'];
  const harmless = ['Maria', 'Ana-Clara', 'a=b', '-', 'José "Zé"; irmão'];
  const phone = '+55 (11) 99999-8888';
  let url: string;
  let token: string;

  beforeAll(async () => {
    token = await createAccount('relatorio', 'company');
    const event = await createEvent(token);
    url = `/api/events/${event.id}/reports?type=guests`;
    await db.insert(eventGuests).values(
      [...formulas, ...harmless].map((name, i) => ({ eventId: event.id, name, notes: name, email: `g${i}@example.com`, phone }))
    );
  });

  const download = async (format: 'csv' | 'xlsx') => {
    const res = await call('get', `${url}&format=${format}`, token)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    return res.body as Buffer;
  };

  it('neutraliza fórmulas e preserva textos comuns e telefones', async () => {
    const book = xlsx.read((await download('csv')).toString('utf8').slice(1), { type: 'string', raw: true, FS: ';' });
    const rows = xlsx.utils.sheet_to_json<Record<string, string>>(book.Sheets[book.SheetNames[0]]);
    const byEmail = new Map(rows.map((r) => [r.Email, r]));
    formulas.forEach((text, i) => {
      expect(byEmail.get(`g${i}@example.com`)!.Nome.startsWith("'")).toBe(true);
      expect(byEmail.get(`g${i}@example.com`)!['Observações'].startsWith("'")).toBe(true);
    });
    harmless.forEach((text, i) => expect(byEmail.get(`g${formulas.length + i}@example.com`)!.Nome).toBe(text));
    expect(rows.every((r) => r.Telefone === phone)).toBe(true);
  });

  it('quebra de linha no meio do texto não cria uma linha nova com fórmula', async () => {
    const [{ eventId }] = await db.select().from(eventGuests).limit(1);
    await db.insert(eventGuests).values({ eventId, name: 'Zeca\r=1+1', email: 'zeca@example.com' });
    const csv = (await download('csv')).toString('utf8');
    expect(csv).not.toContain('\r');
    expect(csv).toContain('"Zeca\n=1+1"');
  });

  it('XLSX mantém o texto original, sem fórmula', async () => {
    const sheet = Object.values(xlsx.read(await download('xlsx'), { type: 'buffer', cellFormula: true }).Sheets)[0];
    const cells = Object.entries(sheet).filter(([k]) => !k.startsWith('!')).map(([, c]) => c as xlsx.CellObject);
    expect(cells.some((c) => c.f)).toBe(false);
    expect(cells.map((c) => c.v)).toContain(formulas[0]);
  });
});

import { describe, it, expect, vi, beforeAll } from 'vitest';
import request from 'supertest';
import sharp from 'sharp';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { db } from '../src/config/database.js';
import { eventCheckins, eventGuests, eventUsers, events, musicRequests, organizationMembers, users } from '../src/models/schema.js';
import { STAFF_COOKIE } from '../src/middleware/auth.js';
import { generateJWT } from '../src/services/auth.service.js';
import { invitationService } from '../src/services/invitation.service.js';
import { planService } from '../src/services/plan.service.js';
import { ensureSchema } from '../src/config/ensureSchema.js';

// Real services and middleware against an in-memory database: nothing here reaches DATABASE_URL
vi.mock('../src/config/database.js', async () => (await import('./helpers/memoryDatabase.js')).createMemoryDatabase());

const app = createApp();
type Account = { id: number; email: string; token: string; organizationId: number };
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

let requests = 0;
/** Each request comes from its own address, so the rate limiters do not interfere. */
function call(method: Method, url: string, auth?: Account | string) {
  requests += 1;
  const req = request(app)[method](url).set('X-Forwarded-For', `10.0.${requests >> 8}.${requests & 255}`);
  if (typeof auth === 'string') return req.set('Cookie', `${STAFF_COOKIE}=${auth}`);
  return auth ? req.set('Authorization', `Bearer ${auth.token}`) : req;
}

async function createAccount(name: string, email = `${name}@example.com`): Promise<Account> {
  const [created] = await db.insert(users).values({ name, email, passwordHash: 'x', accountType: 'company' }).returning();
  await planService.provisionWorkspaceForUser(created.id, name, 'company', `${name} Ltda`, 'company_pro');
  const [user] = await db.select().from(users).where(eq(users.id, created.id));
  return { id: user.id, email, token: generateJWT(user, { mfa: true }), organizationId: user.defaultOrganizationId! };
}

async function createEvent(owner: Account, title: string) {
  const endDate = new Date(Date.now() + 5 * 86_400_000).toISOString();
  const res = await call('post', '/api/events', owner).send({ title, endDate }).expect(201);
  await db.update(events).set({ enableDjPlaylist: true }).where(eq(events.id, res.body.data.id));
  return res.body.data as { id: number; uuid: string };
}

let songs = 0;
async function requestSong(event: { uuid: string }): Promise<string> {
  songs += 1;
  const res = await call('post', `/api/events/${event.uuid}/music`).send({ title: `Música ${songs}`, artist: 'Banda' });
  expect(res.status).toBe(201);
  return res.body.data.id;
}

/** Opens an exclusive link and returns the session cookie value. */
async function openLink(accessLink: string): Promise<string> {
  const res = await call('post', '/api/staff-access').send({ token: accessLink.split('/acesso/')[1] }).expect(200);
  const cookie = ([] as string[]).concat(res.headers['set-cookie']).find((c) => c.startsWith(`${STAFF_COOKIE}=`))!;
  return cookie.split(';')[0].slice(STAFF_COOKIE.length + 1);
}

async function authorizeDj(event: { id: number }, by: Account, email: string): Promise<string> {
  const res = await call('post', `/api/events/${event.id}/djs`, by).send({ email });
  expect(res.status).toBe(201);
  return res.body.data.accessLink;
}

let owner: Account;
let stranger: Account;
let superAdmin: Account;
let event: { id: number; uuid: string };
let strangerEvent: { id: number; uuid: string };
let guestId: number;
let photoId: number;

beforeAll(async () => {
  await ensureSchema();
  owner = await createAccount('dona');
  stranger = await createAccount('estranho');
  superAdmin = await createAccount('super', 'admin@fotoqr.com');
  event = await createEvent(owner, 'Casamento privado');
  strangerEvent = await createEvent(stranger, 'Evento do estranho');

  const guest = await call('post', `/api/events/${event.id}/guests`, owner).send({ name: 'Maria', email: 'maria@example.com' });
  guestId = guest.body.data.id;
  const photo = await sharp({ create: { width: 300, height: 300, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const upload = await call('post', `/api/events/${event.uuid}/photos`).attach('photos', photo, 'foto.jpg');
  expect(upload.body.summary.success).toBe(1);
  photoId = upload.body.results[0].id;
}, 60_000);

describe('1. Evento pelo ID numérico', () => {
  it.each(['', '/photos', '/download', '/music'])('anônimo recebe 404 em /api/events/:id%s', async (path) => {
    expect((await call('get', `/api/events/${event.id}${path}`)).status).toBe(404);
  });

  it('usuário de outra conta também recebe 404', async () => {
    expect((await call('get', `/api/events/${event.id}`, stranger)).status).toBe(404);
  });

  it('convidado continua entrando pelo UUID e a dona pelo ID', async () => {
    for (const path of ['', '/photos', '/gallery', '/download', '/music']) {
      expect((await call('get', `/api/events/${event.uuid}${path}`)).status).toBe(200);
    }
    expect((await call('get', `/api/events/${event.id}`, owner)).status).toBe(200);
    expect((await call('get', `/api/events/${event.id}/photos`, owner)).body.data).toHaveLength(1);
  });
});

describe('2. Cadastro com e-mail de super admin', () => {
  const body = { name: 'Invasor', password: 'Xk9!vbTq#22pL', accountType: 'personal' };

  it.each(['superadmin-test@fotoqr.local', ' SuperAdmin-Test@FotoQR.local '])('recusa "%s"', async (email) => {
    const res = await call('post', '/api/auth/register').send({ ...body, email });
    expect(res.status).toBe(403);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await db.select().from(users).where(eq(users.email, 'superadmin-test@fotoqr.local'))).toHaveLength(0);
  });

  it('cadastro comum continua funcionando, sem privilégio', async () => {
    const res = await call('post', '/api/auth/register').send({ ...body, email: 'nova@example.com' });
    expect(res.status).toBe(201);
    expect(res.body.user.role).not.toBe('super_admin');
  });
});

describe('3. Link de DJ e leitor vale só para o próprio evento', () => {
  it.each(['super admin', 'dona do outro evento'])('DJ com a conta de %s não alcança outro evento', async (who) => {
    const target = who === 'super admin' ? superAdmin : owner;
    const session = await openLink(await authorizeDj(strangerEvent, stranger, target.email));
    const songId = await requestSong(event);
    for (const id of [event.id, event.uuid]) {
      expect((await call('patch', `/api/events/${id}/music/${songId}/status`, session).send({ status: 'rejected' })).status).toBe(403);
      expect((await call('delete', `/api/events/${id}/music/${songId}`, session)).status).toBe(403);
    }
    const [song] = await db.select().from(musicRequests).where(eq(musicRequests.id, Number(songId)));
    expect(song.status).toBe('pending');

    // The console of the link's own event keeps working, by UUID (what the app uses)
    const ownSong = await requestSong(strangerEvent);
    expect((await call('patch', `/api/events/${strangerEvent.uuid}/music/${ownSong}/status`, session).send({ status: 'played' })).status).toBe(200);
    expect((await call('delete', `/api/events/${strangerEvent.uuid}/music/${ownSong}`, session)).status).toBe(200);
  });

  it('a sessão do link não expõe o perfil de super admin nem a chave interna', async () => {
    const link = await call('get', `/api/events/${strangerEvent.id}/staff/dj/${superAdmin.id}/link`, stranger);
    const me = await call('get', '/api/auth/me', await openLink(link.body.data.link));
    expect(me.body.user.role).toBe('dj');
    expect(me.body.user.scope).toEqual({ kind: 'dj', eventId: strangerEvent.id, eventUuid: strangerEvent.uuid });
  });

  it('leitor só faz check-in no evento do link', async () => {
    const own = await call('post', `/api/events/${event.id}/readers`, owner).send({ userEmail: 'portaria@example.com' });
    const foreign = await call('post', `/api/events/${strangerEvent.id}/readers`, stranger).send({ userEmail: superAdmin.email });
    const { entryCode } = await invitationService.createInvitation(event.id, guestId, owner.id);
    const checkin = (session: string, eventId: unknown) =>
      call('post', '/api/checkin/validate', session).send({ eventId, token: entryCode });

    const foreignSession = await openLink(foreign.body.data.accessLink);
    for (const eventId of [event.id, String(event.id), event.uuid, undefined, [event.id]]) {
      expect((await checkin(foreignSession, eventId)).status).toBe(403);
    }
    expect(await db.select().from(eventCheckins).where(eq(eventCheckins.eventId, event.id))).toHaveLength(0);

    const valid = await checkin(await openLink(own.body.data.accessLink), String(event.id));
    expect(valid.body).toMatchObject({ status: 'VALIDO', guest: { name: 'Maria' } });
  });
});

describe('4. Leitor só pode ser adicionado por e-mail', () => {
  it.each([{ userId: 1 }, { userEmail: 1 }, { userEmail: '1' }, { userEmail: '' }])('recusa %j', async (body) => {
    const before = (await call('get', `/api/events/${event.id}/readers`, owner)).body.data.length;
    expect((await call('post', `/api/events/${event.id}/readers`, owner).send(body)).status).toBe(400);
    expect((await call('get', `/api/events/${event.id}/readers`, owner)).body.data).toHaveLength(before);
  });
});

describe('5. Erros de banco nunca mostram o SQL', () => {
  const paths = [
    `/api/events/${encodeURIComponent('não encontrado\0')}`,
    `/api/events/${encodeURIComponent('inválido\0')}/gallery`,
    `/api/satisfaction/public/${encodeURIComponent('limite\0')}`,
    '/api/photos/99999999999',
  ];
  it.each(paths)('GET %s', async (path) => {
    const res = await call('get', path);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toMatch(/select|insert|update|params|failed query/i);
  });
});

describe('6. Sessão do link termina com o link', () => {
  const session = async (email: string) => {
    const cookie = await openLink(await authorizeDj(event, owner, email));
    expect((await call('get', '/api/auth/me', cookie)).body.user?.email).toBe(email);
    const [{ id }] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
    return { cookie, id };
  };
  const isRejected = async (cookie: string) => {
    const songId = await requestSong(event);
    const res = await call('delete', `/api/events/${event.uuid}/music/${songId}`, cookie);
    expect(res.status).toBe(401);
    expect((await call('get', '/api/auth/me', cookie)).body.user).toBeNull();
  };

  it('ao gerar um novo link; o novo funciona', async () => {
    const { cookie, id } = await session('dj1@example.com');
    const res = await call('post', `/api/events/${event.id}/staff/dj/${id}/regenerate-link`, owner).expect(200);
    await isRejected(cookie);
    const renewed = await openLink(res.body.data.link);
    expect((await call('get', '/api/auth/me', renewed)).body.user.email).toBe('dj1@example.com');
  });

  it('ao remover o DJ', async () => {
    const { cookie, id } = await session('dj2@example.com');
    await call('delete', `/api/events/${event.id}/djs/${id}`, owner).expect(200);
    await isRejected(cookie);
  });
});

describe.each(['/api/events', '/api/v1/events'])('7. PUT %s/:id valida os dados', (base) => {
  it.each([
    { status: 'qualquer' },
    { status: { a: 1 } },
    { description: 'x'.repeat(2001) },
    { description: { a: 1 } },
    { title: 'x' },
    { title: 'x'.repeat(256) },
    { capacity: 'abc' },
    { capacity: 1.5 },
    { startAt: 'abc' },
    { endAt: 'abc' },
    { endAt: '2000-01-01', startAt: '2001-01-01' },
    { startAt: '2999-01-01' },
  ])('recusa %j', async (body) => {
    const [before] = await db.select().from(events).where(eq(events.id, event.id));
    expect((await call('put', `${base}/${event.id}`, owner).send(body)).status).toBe(400);
    const [after] = await db.select().from(events).where(eq(events.id, event.id));
    expect(after).toEqual(before);
  });

  it('salva dados válidos e mantém o UUID', async () => {
    const body = { title: 'Casamento', description: 'Festa', capacity: 100, status: 'published' };
    const res = await call('put', `${base}/${event.id}`, owner).send(body);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ ...body, uuid: event.uuid });
  });

  it('estranho recebe 403', async () => {
    expect((await call('put', `${base}/${event.id}`, stranger).send({ title: 'Invadido' })).status).toBe(403);
  });
});

describe('8. Entrada inválida não vira erro 500', () => {
  it.each<[Method, string, object | undefined, number]>([
    ['get', '/guests?search[a]=1&category[b]=2', undefined, 200],
    ['post', '/guests', { name: 'Maria', email: 'maria@example.com' }, 409],
    ['post', '/invitations', { guestId: { a: 1 } }, 400],
    ['post', '/invitations', { guestId: 'abc' }, 400],
    ['post', '/cover', { startAt: 'abc' }, 400],
  ])('%s /api/events/:id%s %j → %i', async (method, path, body, status) => {
    const res = await call(method, `/api/events/${event.id}${path}`, owner).send(body);
    expect(res.status).toBe(status);
  });

  it('ID acima do limite do banco responde 404', async () => {
    expect((await call('get', '/api/events/99999999999', owner)).status).toBe(404);
    expect((await call('get', '/api/events/99999999999/guests', owner)).status).toBe(404);
  });

  it('criação de evento, dados da empresa e plano', async () => {
    const endAt = '2030-01-01';
    expect((await call('post', '/api/events', owner).send({ title: 'Festa', endAt, description: {} })).status).toBe(400);
    expect((await call('patch', '/api/organizations/profile', owner).send({ name: 'Empresa', document: {} })).status).toBe(400);
    const plan = `/api/admin/users/${owner.id}/plan`;
    expect((await call('patch', plan, superAdmin).send({ status: 'qualquer' })).status).toBe(400);
    expect((await call('patch', plan, superAdmin).send({ accountType: 'qualquer' })).status).toBe(400);
  });
});

describe('Matriz de permissões do evento', () => {
  // Read routes of the owner's panel, by who may open them
  const paths = ['stats', 'guests', 'invitations', 'messages', 'readers', 'checkins', 'dashboard', 'reports', 'audit-logs', 'djs', 'qr-customization'];

  it('anônimo recebe 401 e estranho 403/404', async () => {
    for (const path of paths) {
      expect([path, (await call('get', `/api/events/${event.id}/${path}`)).status]).toEqual([path, 401]);
      expect([403, 404]).toContain((await call('get', `/api/events/${event.id}/${path}`, stranger)).status);
    }
  });

  it('operador da equipe não administra; coadministrador sim', async () => {
    const operator = await createAccount('operador');
    const coAdmin = await createAccount('coadmin');
    await db.insert(organizationMembers).values({ organizationId: owner.organizationId, userId: operator.id, role: 'operator' });
    await db.insert(eventUsers).values({ eventId: event.id, userId: coAdmin.id, role: 'admin' });
    expect((await call('get', `/api/events/${event.id}/guests`, operator)).status).toBe(403);
    expect((await call('get', `/api/events/${event.id}/guests`, coAdmin)).status).toBe(200);
  });

  it('estranho não altera nem apaga nada', async () => {
    const attempts: Array<[Method, string]> = [
      ['delete', `/api/events/${event.id}`],
      ['patch', `/api/events/${event.id}/toggle`],
      ['put', `/api/guests/${guestId}`],
      ['delete', `/api/events/${event.id}/guests/${guestId}`],
      // Own event in the URL, somebody else's guest
      ['delete', `/api/events/${strangerEvent.id}/guests/${guestId}`],
      ['delete', `/api/photos/${photoId}`],
    ];
    for (const [method, path] of attempts) {
      const { status } = await call(method, path, stranger).send({ name: 'Invadido' });
      expect([path, [403, 404].includes(status)]).toEqual([path, true]);
    }
    expect((await db.select().from(eventGuests).where(eq(eventGuests.id, guestId)))[0].name).toBe('Maria');
    expect((await call('get', `/api/events/${event.id}/photos`, owner)).body.data).toHaveLength(1);
  });

  it('só o super admin acessa /api/admin', async () => {
    expect((await call('get', '/api/admin/users')).status).toBe(401);
    expect((await call('get', '/api/admin/users', owner)).status).toBe(403);
    expect((await call('get', '/api/admin/users', superAdmin)).status).toBe(200);
  });
});

describe('Injeção SQL', () => {
  const payloads = ["' OR '1'='1", "'; DROP TABLE users;--", "') UNION SELECT null,version()--"];

  it.each(payloads)('é tratada como texto: %s', async (payload) => {
    const search = await call('get', `/api/events/${event.id}/guests?search=${encodeURIComponent(payload)}`, owner);
    expect(search.body.data).toHaveLength(0);
    expect((await call('get', `/api/events/${encodeURIComponent(payload)}`)).status).toBe(404);
    expect((await call('post', '/api/auth/login').send({ email: owner.email, password: `${payload}aaaaaaaa` })).status).toBe(401);

    const guest = await call('post', `/api/events/${event.id}/guests`, owner).send({ name: payload });
    expect(guest.body.data.name).toBe(payload);
    expect((await db.select().from(users)).length).toBeGreaterThan(0);
  });
});

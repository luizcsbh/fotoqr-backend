import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { generateJWT } from '../src/services/auth.service.js';

describe('Notification routes', () => {
  const app = createApp();
  const validToken = generateJWT({
    id: 1,
    email: 'organizador@evento.com',
    name: 'Carlos Organizador',
  });

  it('DELETE /api/notifications/:id requires authentication', async () => {
    const res = await request(app).delete('/api/notifications/1');

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('DELETE /api/notifications/:id rejects an invalid ID', async () => {
    const res = await request(app)
      .delete('/api/notifications/invalid')
      .set('Authorization', `Bearer ${validToken}`);

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toContain('ID de notificação inválido');
  });

  it('DELETE /api/notifications (all) requires authentication', async () => {
    const res = await request(app).delete('/api/notifications');

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('POST /api/notifications/delete requires authentication', async () => {
    const res = await request(app).post('/api/notifications/delete').send({ ids: [1] });

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it.each([
    ['no ids', {}],
    ['an empty list', { ids: [] }],
    ['a non-numeric id', { ids: [1, 'abc'] }],
    ['a negative id', { ids: [-3] }],
    ['a fractional id', { ids: [1.5] }],
    ['more than 100 ids', { ids: Array.from({ length: 101 }, (_, i) => i + 1) }],
  ])('POST /api/notifications/delete rejects %s', async (_label, body) => {
    const res = await request(app)
      .post('/api/notifications/delete')
      .set('Authorization', `Bearer ${validToken}`)
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toContain('IDs de notificação válidos');
  });
});

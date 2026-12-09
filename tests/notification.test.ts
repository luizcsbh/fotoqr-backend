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
});

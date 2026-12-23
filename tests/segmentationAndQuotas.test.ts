import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { generateJWT } from '../src/services/auth.service.js';
import { planService, DEFAULT_PLANS, AccountContext } from '../src/services/plan.service.js';
import { paymentGateway } from '../src/services/paymentGateway.service.js';
import { quotaService, QuotaExceededError } from '../src/services/quota.service.js';
import { aiQuotaService } from '../src/services/aiQuota.service.js';
import { eventService } from '../src/services/event.service.js';
import { photoService } from '../src/services/photo.service.js';
import { rbacService } from '../src/middleware/rbac.js';
import * as moderationService from '../src/services/moderation.service.js';
import { userAdminService } from '../src/services/userAdmin.service.js';

const REGULAR_USER = { id: 999921, email: 'pessoal-test@fotoqr.local', name: 'Ana Pessoal', role: 'user' };
const SUPER_ADMIN = { id: 999922, email: 'superadmin-test@fotoqr.local', name: 'Super Admin', role: 'super_admin' };

function makeContext(slug: string, overrides?: Partial<AccountContext['usage']>): AccountContext {
  const def = DEFAULT_PLANS.find((p) => p.slug === slug) ?? DEFAULT_PLANS[0];
  return {
    accountType: def.segment,
    organization: {
      id: 77,
      name: def.segment === 'company' ? 'Agência Teste' : 'Ana Pessoal',
      slug: 'org-test',
      type: def.segment,
      memberRole: 'owner',
    },
    plan: {
      id: 1,
      slug: def.slug,
      name: def.name,
      segment: def.segment,
      priceCents: def.priceCents,
      billingInterval: def.billingInterval,
      maxActiveEvents: def.maxActiveEvents,
      maxMembers: def.maxMembers,
      retentionDays: def.retentionDays,
      features: def.features,
    },
    subscription: {
      status: 'active',
      currentPeriodStart: new Date(),
      currentPeriodEnd: null,
      extraStorageBytes: 0,
      extraAiCredits: 0,
    },
    usage: {
      storageBytesUsed: 0,
      storageLimitBytes: def.storageLimitBytes,
      aiCreditsUsed: 0,
      aiCreditsLimit: def.aiCreditsMonthly,
      aiPeriodStart: new Date(),
      activeEventsCount: 0,
      maxActiveEvents: def.maxActiveEvents,
      ...overrides,
    },
  };
}

describe('User Segmentation, Storage Quotas & Plan Migration Policy', () => {
  const app = createApp();
  const userToken = generateJWT(REGULAR_USER as never);
  const superToken = generateJWT(SUPER_ADMIN as never, { mfa: true });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('disables automatic photo analysis and offers manual review by plan', async () => {
    for (const plan of DEFAULT_PLANS) {
      expect(plan.features.aiModeration).toBe(false);
      expect(plan.aiCreditsMonthly).toBe(0);
      expect(plan.features.manualPhotoReview).toBe(plan.slug !== 'personal_free');
      expect(plan.features.messageWall).toBe(plan.slug !== 'personal_free');
      expect(plan.features.satisfactionSurvey).toBe(plan.segment === 'company');
    }

    const res = await request(app).get('/api/plans');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const list = res.body.data as Array<{
      slug: string;
      segment: 'personal' | 'company';
      features: {
        aiModeration: boolean;
        manualPhotoReview: boolean;
        messageWall: boolean;
        satisfactionSurvey: boolean;
      };
    }>;
    expect(list.map((p) => p.slug)).toEqual(
      expect.arrayContaining(['personal_free', 'personal_plus', 'company_pro', 'company_agency', 'company_enterprise'])
    );
    expect(list.every((plan) => !plan.features.aiModeration)).toBe(true);
    expect(list.find((p) => p.slug === 'personal_free')?.features.manualPhotoReview).toBe(false);
    for (const slug of ['personal_plus', 'company_pro', 'company_agency', 'company_enterprise']) {
      expect(list.find((plan) => plan.slug === slug)?.features.manualPhotoReview).toBe(true);
    }
    expect(list.find((p) => p.slug === 'personal_free')?.features.messageWall).toBe(false);
    expect(list.find((p) => p.slug === 'personal_plus')?.features.messageWall).toBe(true);
    expect(list.every((plan) => plan.features.satisfactionSurvey === (plan.segment === 'company'))).toBe(true);
  });

  it('POST /api/auth/register rejects an invalid accountType', async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Teste Conta',
      email: 'teste-conta@example.com',
      password: 'Password@123',
      accountType: 'invalid_segment',
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Tipo de conta inválido');
  });

  it('blocks personal_free accounts from corporate invitation/checkin/staff endpoints with 403 FEATURE_NOT_IN_PLAN', async () => {
    vi.spyOn(rbacService, 'resolveEventId').mockResolvedValue(555);
    vi.spyOn(rbacService, 'getEventAccess').mockResolvedValue({
      eventId: 555,
      isOwner: true,
      isAdmin: true,
      isReader: true,
    });
    vi.spyOn(planService, 'getEventContext').mockResolvedValue(makeContext('personal_free'));

    const guestsRes = await request(app)
      .post('/api/events/555/guests')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ name: 'Convidado', email: 'c@example.com' });

    expect(guestsRes.status).toBe(403);
    expect(guestsRes.body.code).toBe('FEATURE_NOT_IN_PLAN');

    const staffRes = await request(app)
      .get('/api/events/555/staff/dj/1/link')
      .set('Authorization', `Bearer ${userToken}`);

    expect(staffRes.status).toBe(403);
    expect(staffRes.body.code).toBe('FEATURE_NOT_IN_PLAN');
  });

  it('blocks photo uploads with 413 STORAGE_QUOTA_EXCEEDED when storage quota is full', async () => {
    vi.spyOn(eventService, 'getEventByUuid').mockResolvedValue({
      id: 556,
      uuid: 'uuid-full-storage',
      userId: REGULAR_USER.id,
      organizationId: 77,
      title: 'Festa Lotada',
      isActive: true,
      storageMode: 'fallback',
    } as never);
    vi.spyOn(quotaService, 'hasStorageCapacity').mockResolvedValue({
      allowed: false,
      remainingBytes: 0,
      limitBytes: 500 * 1024 * 1024,
    });
    const modSpy = vi.spyOn(moderationService, 'moderateImage');

    const mockJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const res = await request(app)
      .post('/api/events/uuid-full-storage/photos')
      .attach('photos', mockJpeg, 'foto.jpg');

    expect(res.status).toBe(413);
    expect(res.body.code).toBe('STORAGE_QUOTA_EXCEEDED');
    expect(modSpy).not.toHaveBeenCalled();
  });

  it('skips AI moderation on free/personal plans without holding photos in pending review', async () => {
    vi.spyOn(eventService, 'getEventByUuid').mockResolvedValue({
      id: 559,
      uuid: 'uuid-personal-free',
      userId: REGULAR_USER.id,
      organizationId: 77,
      title: 'Aniversário Pessoal',
      isActive: true,
      storageMode: 'fallback',
    } as never);
    vi.spyOn(quotaService, 'hasStorageCapacity').mockResolvedValue({
      allowed: true,
      remainingBytes: 100_000_000,
      limitBytes: 500_000_000,
    });
    vi.spyOn(aiQuotaService, 'checkAvailability').mockResolvedValue({
      enabled: false,
      allowed: false,
      used: 0,
      limit: 0,
      remaining: 0,
    });
    const modSpy = vi.spyOn(moderationService, 'moderateImage');
    const uploadSpy = vi.spyOn(photoService, 'processAndUpload').mockResolvedValue([
      {
        id: 321,
        originalFilename: 'foto.jpg',
        storedFilename: 'foto.jpg',
        storageProvider: 'database',
        storagePath: 'database',
        fileSize: 1024,
        status: 'success',
        pendingApproval: false,
      },
    ]);

    const mockJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const res = await request(app)
      .post('/api/events/uuid-personal-free/photos')
      .attach('photos', mockJpeg, 'foto.jpg');

    expect(res.status).toBe(200);
    expect(res.body.summary.pendingApproval).toBe(0);
    expect(modSpy).not.toHaveBeenCalled();
    const reviewMap = uploadSpy.mock.calls[0][3] as Map<Express.Multer.File, string>;
    expect(reviewMap.size).toBe(0);
  });

  it('does not analyze company-plan uploads when automatic analysis is disabled', async () => {
    vi.spyOn(eventService, 'getEventByUuid').mockResolvedValue({
      id: 557,
      uuid: 'uuid-ai-exhausted',
      userId: REGULAR_USER.id,
      organizationId: 77,
      title: 'Festa Sem IA',
      isActive: true,
      storageMode: 'fallback',
    } as never);
    vi.spyOn(quotaService, 'hasStorageCapacity').mockResolvedValue({
      allowed: true,
      remainingBytes: 100_000_000,
      limitBytes: 500_000_000,
    });
    vi.spyOn(aiQuotaService, 'checkAvailability').mockResolvedValue({
      enabled: false,
      allowed: false,
      used: 0,
      limit: 0,
      remaining: 0,
    });
    const modSpy = vi.spyOn(moderationService, 'moderateImage');
    const uploadSpy = vi.spyOn(photoService, 'processAndUpload').mockResolvedValue([
      {
        id: 123,
        originalFilename: 'foto.jpg',
        storedFilename: 'foto.jpg',
        storageProvider: 'database',
        storagePath: 'database',
        fileSize: 1024,
        status: 'success',
        pendingApproval: false,
      },
    ]);

    const mockJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const res = await request(app)
      .post('/api/events/uuid-ai-exhausted/photos')
      .attach('photos', mockJpeg, 'foto.jpg');

    expect(res.status).toBe(200);
    expect(res.body.summary.pendingApproval).toBe(0);
    expect(modSpy).not.toHaveBeenCalled();
    const reviewMap = uploadSpy.mock.calls[0][3] as Map<Express.Multer.File, string>;
    expect(reviewMap.size).toBe(0);
  });

  it('enforces the plan migration policy on preview and selection routes', async () => {
    vi.spyOn(planService, 'previewPlanMigration').mockResolvedValueOnce({
      allowed: false,
      fromPlan: {
        slug: 'company_pro',
        name: 'Empresa Pro',
        segment: 'company',
        storageLimitBytes: 50 * 1024 * 1024 * 1024,
        aiCreditsLimit: 10000,
        maxActiveEvents: 8,
        maxMembers: 3,
      },
      toPlan: {
        slug: 'personal_free',
        name: 'Pessoal Grátis',
        segment: 'personal',
        storageLimitBytes: 500 * 1024 * 1024,
        aiCreditsLimit: 0,
        maxActiveEvents: 1,
        maxMembers: 1,
      },
      direction: 'downgrade',
      blockers: [
        {
          code: 'MIGRATION_STORAGE_EXCEEDS_LIMIT',
          message: 'O armazenamento ocupado excede o limite do plano Pessoal Grátis.',
        },
      ],
      warnings: [],
      effects: {
        storageBytesUsed: 900 * 1024 * 1024,
        targetStorageLimitBytes: 500 * 1024 * 1024,
        eventsToPauseCount: 0,
        membersToRemoveCount: 0,
        losesAiModeration: true,
        losesCompanySuite: true,
        preservesAiUsageInCycle: false,
      },
      policyRules: [],
    });

    const previewRes = await request(app)
      .get('/api/plans/migration-preview?planSlug=personal_free')
      .set('Authorization', `Bearer ${userToken}`);

    expect(previewRes.status).toBe(200);
    expect(previewRes.body.data.allowed).toBe(false);
    expect(previewRes.body.data.blockers[0].code).toBe('MIGRATION_STORAGE_EXCEEDS_LIMIT');

    // Without a gateway (production), a paid plan is not activated by the customer
    vi.spyOn(paymentGateway, 'get').mockReturnValue(null);
    const selectSpy = vi.spyOn(planService, 'selectPlanForUser').mockResolvedValueOnce({
      context: makeContext('personal_free'),
      migration: { eventsPaused: 0, membersRemoved: 0 },
    });

    const paidRes = await request(app)
      .post('/api/plans/select')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ planSlug: 'company_pro', companyName: 'Minha Produtora', acceptPolicy: true });
    expect(paidRes.status).toBe(402);
    const typeRes = await request(app)
      .patch('/api/plans/account-type')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ accountType: 'company', acceptPolicy: true });
    expect(typeRes.status).toBe(402);
    expect(selectSpy).not.toHaveBeenCalled();

    const selectRes = await request(app)
      .post('/api/plans/select')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ planSlug: 'personal_free', acceptPolicy: true });

    expect(selectRes.status).toBe(200);
    expect(selectRes.body.data.plan.slug).toBe('personal_free');
    expect(selectSpy).toHaveBeenCalledWith(REGULAR_USER.id, 'personal_free', undefined, true);
  });

  it('protects super admin plan grant routes and allows manual plan updates for super admin', async () => {
    const forbidden = await request(app)
      .patch('/api/admin/users/5/plan')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ planSlug: 'company_agency' });
    expect(forbidden.status).toBe(403);

    const spy = vi.spyOn(userAdminService, 'updateUserPlan').mockResolvedValueOnce({
      id: 5,
      name: 'Buffet Estrela',
      email: 'buffet@example.com',
      role: 'user',
      accountType: 'company',
      planSlug: 'company_agency',
      planName: 'Agência & Casa de Eventos',
      isActive: true,
      createdAt: new Date(),
      eventCount: 0,
      photoCount: 0,
      hasPassword: true,
      isProtected: false,
    });

    const ok = await request(app)
      .patch('/api/admin/users/5/plan')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ planSlug: 'company_agency', extraAiCredits: 5000 });

    expect(ok.status).toBe(200);
    expect(ok.body.data.planSlug).toBe('company_agency');
    expect(spy).toHaveBeenCalledWith(
      SUPER_ADMIN.id,
      5,
      expect.objectContaining({ planSlug: 'company_agency', extraAiCredits: 5000 })
    );
  });

  it('QuotaExceededError uses 413 for storage and 403 for event limits', () => {
    const storageErr = new QuotaExceededError('Sem espaço', 'STORAGE_QUOTA_EXCEEDED');
    const eventErr = new QuotaExceededError('Limite de eventos', 'EVENT_LIMIT_EXCEEDED');
    expect(storageErr.statusCode).toBe(413);
    expect(eventErr.statusCode).toBe(403);
  });
});

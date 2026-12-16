import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { generateJWT } from '../src/services/auth.service.js';
import { AccountContext, DEFAULT_PLANS, planService } from '../src/services/plan.service.js';
import { reportService } from '../src/services/report.service.js';
import { marketingService } from '../src/services/marketing.service.js';
import { invitationService } from '../src/services/invitation.service.js';

const user = { id: 920031, email: 'metrics-admin@example.com', name: 'Metrics Admin', role: 'user' };
const authHeader = `Bearer ${generateJWT(user as never)}`;
const app = createApp();

function makeContext(accountType: 'company' | 'personal', memberRole: 'owner' | 'admin' | 'operator' = 'owner'): AccountContext {
  const plan = DEFAULT_PLANS.find((item) => item.segment === accountType)!;
  return {
    accountType,
    organization: {
      id: 77,
      name: 'Organização teste',
      slug: 'organizacao-teste',
      type: accountType,
      memberRole,
    },
    plan: {
      id: plan.id,
      slug: plan.slug,
      name: plan.name,
      segment: plan.segment,
      priceCents: plan.priceCents,
      billingInterval: plan.billingInterval,
      maxActiveEvents: plan.maxActiveEvents,
      maxMembers: plan.maxMembers,
      retentionDays: plan.retentionDays,
      features: plan.features,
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
      storageLimitBytes: plan.storageLimitBytes,
      aiCreditsUsed: 0,
      aiCreditsLimit: plan.aiCreditsMonthly,
      aiPeriodStart: new Date(),
      activeEventsCount: 0,
      maxActiveEvents: plan.maxActiveEvents,
    },
  };
}

describe('Métricas empresariais e mala direta', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('returns organization metrics for a company admin with reports enabled', async () => {
    vi.spyOn(planService, 'getAccountContextForUser').mockResolvedValue(makeContext('company'));
    const metrics = vi.spyOn(reportService, 'getOrganizationMetrics').mockResolvedValue({
      totals: {
        eventCount: 0,
        totalGuests: 0,
        totalInvitations: 0,
        totalCheckins: 0,
        absentGuests: 0,
        sentEmail: 0,
        sentWhatsApp: 0,
        surveyResponses: 0,
        attendanceRate: 0,
        satisfactionAverage: 0,
      },
      events: [],
    });

    const response = await request(app).get('/api/organizations/metrics').set('Authorization', authHeader);

    expect(response.status).toBe(200);
    expect(metrics).toHaveBeenCalledWith(77);
    expect(response.body.data.events).toEqual([]);
  });

  it('denies consolidated metrics to personal plans and non-admin company members', async () => {
    const accountContext = vi.spyOn(planService, 'getAccountContextForUser');
    const metrics = vi.spyOn(reportService, 'getOrganizationMetrics').mockResolvedValue({
      totals: {
        eventCount: 0,
        totalGuests: 0,
        totalInvitations: 0,
        totalCheckins: 0,
        absentGuests: 0,
        sentEmail: 0,
        sentWhatsApp: 0,
        surveyResponses: 0,
        attendanceRate: 0,
        satisfactionAverage: 0,
      },
      events: [],
    });

    accountContext.mockResolvedValueOnce(makeContext('personal'));
    const personalResponse = await request(app).get('/api/organizations/metrics').set('Authorization', authHeader);
    expect(personalResponse.status).toBe(403);

    accountContext.mockResolvedValueOnce(makeContext('company', 'operator'));
    const memberResponse = await request(app).get('/api/organizations/metrics').set('Authorization', authHeader);
    expect(memberResponse.status).toBe(403);
    expect(metrics).not.toHaveBeenCalled();
  });

  it('restricts campaign dispatch to opted-in lists through the marketing service', async () => {
    vi.spyOn(planService, 'getAccountContextForUser').mockResolvedValue(makeContext('company', 'admin'));
    const sendCampaign = vi.spyOn(marketingService, 'sendCampaign').mockResolvedValue({
      id: 91,
      status: 'sent',
      recipientCount: 4,
      sentCount: 4,
      failedCount: 0,
      skippedCount: 0,
    });

    const response = await request(app)
      .post('/api/organizations/campaigns')
      .set('Authorization', authHeader)
      .send({ subject: 'Novidades', body: 'Informações sobre o próximo evento.' });

    expect(response.status).toBe(200);
    expect(sendCampaign).toHaveBeenCalledWith(77, 920031, 'Novidades', 'Informações sobre o próximo evento.');
    expect(response.body.data.sentCount).toBe(4);
  });

  it('records an explicit marketing choice from a valid public invitation', async () => {
    vi.spyOn(invitationService, 'findInvitationIdByToken').mockResolvedValue(45);
    const setConsent = vi.spyOn(marketingService, 'setConsentForInvitation').mockResolvedValue({ marketingConsent: true });

    const response = await request(app)
      .post('/api/invitations/public/invite-token/marketing-consent')
      .send({ optedIn: true });

    expect(response.status).toBe(200);
    expect(setConsent).toHaveBeenCalledWith(45, true);
    expect(response.body.data.marketingConsent).toBe(true);
  });
});

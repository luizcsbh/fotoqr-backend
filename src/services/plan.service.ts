import { eq, and, sql, asc, desc, ne } from 'drizzle-orm';
import { db } from '../config/database.js';
import {
  plans,
  organizations,
  organizationMembers,
  subscriptions,
  organizationUsage,
  users,
  events,
  Plan,
  PlanFeatures,
  AccountType,
  OrganizationMemberRole,
} from '../models/schema.js';
import { logger } from '../utils/logger.js';
import { isTermOver, paidTermEnd, RENEWAL_WINDOW_MS } from '../utils/planTerm.js';

const MB = 1024 * 1024;
const GB = 1024 * MB;
const TB = 1024 * GB;

export const DEFAULT_PLANS: Array<{
  slug: string;
  name: string;
  description: string;
  segment: AccountType;
  priceCents: number;
  billingInterval: string;
  storageLimitBytes: number;
  aiCreditsMonthly: number;
  maxActiveEvents: number | null;
  maxMembers: number | null;
  retentionDays: number | null;
  sortOrder: number;
  features: PlanFeatures;
}> = [
  {
    slug: 'personal_free',
    name: 'Pessoal Grátis',
    description: 'Ideal para quem quer apenas criar um álbum QR rápido e compartilhar fotos de uma festa.',
    segment: 'personal',
    priceCents: 0,
    billingInterval: 'free',
    storageLimitBytes: 500 * MB,
    aiCreditsMonthly: 0,
    maxActiveEvents: 1,
    maxMembers: 1,
    retentionDays: 30,
    sortOrder: 1,
    features: {
      invitations: false,
      checkin: false,
      whatsappDispatch: false,
      djPlaylist: false,
      messageWall: false,
      staffLinks: false,
      reports: false,
      satisfactionSurvey: false,
      aiModeration: false,
      manualPhotoReview: false,
      hideAds: false,
    },
  },
  {
    slug: 'personal_plus',
    name: 'Pessoal Festa Plus',
    description: 'Mais eventos, sem anúncios e com playlist de DJ para compartilhar fotos da festa.',
    segment: 'personal',
    priceCents: 3990,
    billingInterval: 'monthly',
    storageLimitBytes: 10 * GB,
    aiCreditsMonthly: 0,
    maxActiveEvents: 3,
    maxMembers: 1,
    retentionDays: 365,
    sortOrder: 2,
    features: {
      invitations: false,
      checkin: false,
      whatsappDispatch: false,
      djPlaylist: true,
      messageWall: true,
      staffLinks: false,
      reports: false,
      satisfactionSurvey: false,
      aiModeration: false,
      manualPhotoReview: true,
      hideAds: true,
    },
  },
  {
    slug: 'company_pro',
    name: 'Empresa Pro',
    description: 'Para cerimonialistas, fotógrafos e produtores: convites, portaria QR e equipe para organizar eventos.',
    segment: 'company',
    priceCents: 9900,
    billingInterval: 'monthly',
    storageLimitBytes: 50 * GB,
    aiCreditsMonthly: 0,
    maxActiveEvents: 8,
    maxMembers: 3,
    retentionDays: null,
    sortOrder: 3,
    features: {
      invitations: true,
      checkin: true,
      whatsappDispatch: true,
      djPlaylist: true,
      messageWall: true,
      staffLinks: true,
      reports: true,
      satisfactionSurvey: true,
      aiModeration: false,
      manualPhotoReview: true,
      hideAds: true,
    },
  },
  {
    slug: 'company_agency',
    name: 'Agência & Casa de Eventos',
    description: 'Escala multi-eventos com 250 GB e até 12 membros na equipe.',
    segment: 'company',
    priceCents: 24900,
    billingInterval: 'monthly',
    storageLimitBytes: 250 * GB,
    aiCreditsMonthly: 0,
    maxActiveEvents: 30,
    maxMembers: 12,
    retentionDays: 730,
    sortOrder: 4,
    features: {
      invitations: true,
      checkin: true,
      whatsappDispatch: true,
      djPlaylist: true,
      messageWall: true,
      staffLinks: true,
      reports: true,
      satisfactionSurvey: true,
      aiModeration: false,
      manualPhotoReview: true,
      hideAds: true,
    },
  },
  {
    slug: 'company_enterprise',
    name: 'Enterprise',
    description: 'Eventos e equipe ilimitados, com até 1 TB de armazenamento e recursos personalizados.',
    segment: 'company',
    priceCents: 0,
    billingInterval: 'monthly',
    storageLimitBytes: 1 * TB,
    aiCreditsMonthly: 0,
    maxActiveEvents: null,
    maxMembers: null,
    retentionDays: null,
    sortOrder: 5,
    features: {
      invitations: true,
      checkin: true,
      whatsappDispatch: true,
      djPlaylist: true,
      messageWall: true,
      staffLinks: true,
      reports: true,
      satisfactionSurvey: true,
      aiModeration: false,
      manualPhotoReview: true,
      hideAds: true,
    },
  },
];

function normalizePlanForCurrentFeatures(plan: Plan): Plan {
  const defaultPlan = DEFAULT_PLANS.find((item) => item.slug === plan.slug);
  return {
    ...plan,
    description: defaultPlan?.description ?? plan.description,
    aiCreditsMonthly: 0,
    features: {
      ...(defaultPlan?.features ?? {}),
      ...plan.features,
      satisfactionSurvey: Boolean(defaultPlan?.features.satisfactionSurvey),
      aiModeration: false,
      messageWall: defaultPlan?.features.messageWall ?? plan.features?.messageWall ?? false,
      manualPhotoReview:
        defaultPlan?.features.manualPhotoReview ?? plan.features?.manualPhotoReview ?? plan.slug !== 'personal_free',
    },
  };
}

export interface AccountContext {
  accountType: AccountType;
  organization: {
    id: number;
    name: string;
    slug: string;
    type: AccountType;
    memberRole: OrganizationMemberRole;
  };
  plan: {
    id: number;
    slug: string;
    name: string;
    segment: AccountType;
    priceCents: number;
    billingInterval: string;
    maxActiveEvents: number | null;
    maxMembers: number | null;
    retentionDays: number | null;
    features: PlanFeatures;
  };
  subscription: {
    status: string;
    currentPeriodStart: Date;
    currentPeriodEnd: Date | null;
    /** Plan subscribed to: differs from `plan` once the trial or the paid term is over. */
    planSlug: string;
    planName: string;
    /** Asked for by the customer; the plan stays until currentPeriodEnd. */
    canceledAt: Date | null;
    /** The next term may be paid for: the current one is ending or over. */
    renewable: boolean;
    extraStorageBytes: number;
    extraAiCredits: number;
  };
  usage: {
    storageBytesUsed: number;
    storageLimitBytes: number;
    aiCreditsUsed: number;
    aiCreditsLimit: number;
    aiPeriodStart: Date;
    activeEventsCount: number;
    maxActiveEvents: number | null;
  };
}

export interface PlanMigrationPreview {
  allowed: boolean;
  fromPlan: {
    slug: string;
    name: string;
    priceCents: number;
    billingInterval: string;
    segment: AccountType;
    storageLimitBytes: number;
    aiCreditsLimit: number;
    maxActiveEvents: number | null;
    maxMembers: number | null;
  };
  toPlan: {
    slug: string;
    name: string;
    priceCents: number;
    billingInterval: string;
    segment: AccountType;
    storageLimitBytes: number;
    aiCreditsLimit: number;
    maxActiveEvents: number | null;
    maxMembers: number | null;
  };
  /** The change starts at once; the end of the paid term it replaces, whose remaining days are lost. */
  losesTermUntil: Date | null;
  direction: 'upgrade' | 'downgrade' | 'lateral' | 'same';
  blockers: Array<{ code: string; message: string }>;
  warnings: Array<{ code: string; message: string }>;
  effects: {
    storageBytesUsed: number;
    targetStorageLimitBytes: number;
    eventsToPauseCount: number;
    membersToRemoveCount: number;
    losesAiModeration: boolean;
    losesCompanySuite: boolean;
    preservesAiUsageInCycle: boolean;
  };
  policyRules: string[];
}

export class PlanServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code?: string
  ) {
    super(message);
    this.name = 'PlanServiceError';
  }
}

function slugifyBase(text: string): string {
  const base = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || 'espaco';
}

function isSameMonthUTC(a: Date, b: Date): boolean {
  return a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth();
}

export const planService = {
  /**
   * Idempotently inserts or updates the catalog plans. The price is only written when the plan is
   * created: from then on the database decides it (npm run set-plan-price).
   */
  async seedPlans(): Promise<void> {
    for (const def of DEFAULT_PLANS) {
      const [existing] = await db.select({ id: plans.id, priceCents: plans.priceCents }).from(plans).where(eq(plans.slug, def.slug)).limit(1);
      if (!existing) {
        await db.insert(plans).values(def);
      } else {
        if (existing.priceCents !== def.priceCents) {
          logger.info(`Plano ${def.slug}: vale o preço do banco (${existing.priceCents} centavos), não o do código (${def.priceCents}).`);
        }
        await db
          .update(plans)
          .set({
            name: def.name,
            description: def.description,
            segment: def.segment,
            billingInterval: def.billingInterval,
            storageLimitBytes: def.storageLimitBytes,
            aiCreditsMonthly: def.aiCreditsMonthly,
            maxActiveEvents: def.maxActiveEvents,
            maxMembers: def.maxMembers,
            retentionDays: def.retentionDays,
            sortOrder: def.sortOrder,
            features: def.features,
            updatedAt: new Date(),
          })
          .where(eq(plans.id, existing.id));
      }
    }
  },

  async listPublicPlans(): Promise<Plan[]> {
    const rows = await db
      .select()
      .from(plans)
      .where(eq(plans.isActive, true))
      .orderBy(asc(plans.sortOrder), asc(plans.id));

    if (rows.length === 0) {
      await this.seedPlans();
      return db
        .select()
        .from(plans)
        .where(eq(plans.isActive, true))
        .orderBy(asc(plans.sortOrder), asc(plans.id));
    }
    return rows.map(normalizePlanForCurrentFeatures);
  },

  async getPlanBySlug(slug: string): Promise<Plan> {
    let [plan] = await db.select().from(plans).where(eq(plans.slug, slug)).limit(1);
    if (!plan) {
      await this.seedPlans();
      [plan] = await db.select().from(plans).where(eq(plans.slug, slug)).limit(1);
    }
    if (!plan) {
      throw new PlanServiceError(`Plano "${slug}" não encontrado.`, 404, 'PLAN_NOT_FOUND');
    }
    return normalizePlanForCurrentFeatures(plan);
  },

  /**
   * Provisions a personal or company workspace + initial subscription + usage row for a user.
   */
  async provisionWorkspaceForUser(
    userId: number,
    userName: string,
    accountType: AccountType = 'personal',
    companyName?: string,
    overridePlanSlug?: string
  ): Promise<number> {
    const [existingUser] = await db
      .select({ defaultOrganizationId: users.defaultOrganizationId })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (existingUser?.defaultOrganizationId) {
      return existingUser.defaultOrganizationId;
    }

    const [existingOwnedOrg] = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.ownerUserId, userId))
      .limit(1);

    if (existingOwnedOrg) {
      await db
        .update(users)
        .set({ defaultOrganizationId: existingOwnedOrg.id, accountType })
        .where(eq(users.id, userId));
      return existingOwnedOrg.id;
    }

    const normalizedType: AccountType = accountType === 'company' ? 'company' : 'personal';
    const orgName =
      normalizedType === 'company' && companyName?.trim()
        ? companyName.trim().slice(0, 255)
        : normalizedType === 'company'
          ? `${userName.trim().slice(0, 200)} Eventos`
          : userName.trim().slice(0, 255);

    const slug = `${slugifyBase(orgName)}-${userId}-${Math.random().toString(36).slice(2, 6)}`;
    const defaultSlug = overridePlanSlug || (normalizedType === 'company' ? 'company_pro' : 'personal_free');
    const plan = await this.getPlanBySlug(defaultSlug);

    const now = new Date();
    const isTrialCompany = normalizedType === 'company' && !overridePlanSlug;
    const trialEnd = isTrialCompany ? new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000) : null;

    const orgId = await db.transaction(async (tx) => {
      const [org] = await tx
        .insert(organizations)
        .values({
          name: orgName,
          slug,
          type: normalizedType,
          ownerUserId: userId,
        })
        .returning({ id: organizations.id });

      await tx
        .insert(organizationMembers)
        .values({
          organizationId: org.id,
          userId,
          role: 'owner',
        })
        .onConflictDoNothing();

      await tx
        .insert(subscriptions)
        .values({
          organizationId: org.id,
          planId: plan.id,
          status: isTrialCompany ? 'trialing' : 'active',
          currentPeriodStart: now,
          currentPeriodEnd: trialEnd,
          extraStorageBytes: 0,
          extraAiCredits: 0,
        })
        .onConflictDoNothing();

      await tx
        .insert(organizationUsage)
        .values({
          organizationId: org.id,
          storageBytesUsed: 0,
          activeEventsCount: 0,
          aiPeriodStart: now,
          aiCreditsUsed: 0,
        })
        .onConflictDoNothing();

      await tx
        .update(users)
        .set({
          accountType: normalizedType,
          defaultOrganizationId: org.id,
          updatedAt: now,
        })
        .where(eq(users.id, userId));

      await tx
        .update(events)
        .set({ organizationId: org.id })
        .where(and(eq(events.userId, userId), sql`${events.organizationId} IS NULL`));

      return org.id;
    });

    logger.info(`Workspace ${orgId} (${normalizedType}, plano ${plan.slug}) criado para usuário ${userId}`);
    return orgId;
  },

  /**
   * Resolves the primary organization for a user (provisioning one lazily if missing).
   */
  async ensureUserOrganization(userId: number): Promise<{ organizationId: number; memberRole: OrganizationMemberRole }> {
    const [user] = await db
      .select({
        id: users.id,
        name: users.name,
        accountType: users.accountType,
        defaultOrganizationId: users.defaultOrganizationId,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!user) {
      throw new PlanServiceError('Usuário não encontrado.', 404, 'USER_NOT_FOUND');
    }

    if (user.defaultOrganizationId) {
      const [membership] = await db
        .select({ role: organizationMembers.role })
        .from(organizationMembers)
        .where(
          and(
            eq(organizationMembers.organizationId, user.defaultOrganizationId),
            eq(organizationMembers.userId, userId)
          )
        )
        .limit(1);

      return {
        organizationId: user.defaultOrganizationId,
        memberRole: (membership?.role as OrganizationMemberRole) || 'owner',
      };
    }

    const [anyMembership] = await db
      .select({
        organizationId: organizationMembers.organizationId,
        role: organizationMembers.role,
      })
      .from(organizationMembers)
      .where(eq(organizationMembers.userId, userId))
      .limit(1);

    if (anyMembership) {
      await db
        .update(users)
        .set({ defaultOrganizationId: anyMembership.organizationId })
        .where(eq(users.id, userId));
      return {
        organizationId: anyMembership.organizationId,
        memberRole: (anyMembership.role as OrganizationMemberRole) || 'operator',
      };
    }

    const orgId = await this.provisionWorkspaceForUser(
      user.id,
      user.name,
      user.accountType === 'company' ? 'company' : 'personal'
    );
    return { organizationId: orgId, memberRole: 'owner' };
  },

  /**
   * Resets monthly AI credit counter when a new calendar month begins.
   */
  async ensureCurrentAiPeriod(organizationId: number): Promise<void> {
    const [usage] = await db
      .select()
      .from(organizationUsage)
      .where(eq(organizationUsage.organizationId, organizationId))
      .limit(1);

    const now = new Date();
    if (!usage) {
      await db
        .insert(organizationUsage)
        .values({
          organizationId,
          storageBytesUsed: 0,
          activeEventsCount: 0,
          aiPeriodStart: now,
          aiCreditsUsed: 0,
        })
        .onConflictDoNothing();
      return;
    }

    if (!isSameMonthUTC(new Date(usage.aiPeriodStart), now)) {
      await db
        .update(organizationUsage)
        .set({
          aiPeriodStart: now,
          aiCreditsUsed: 0,
          updatedAt: now,
        })
        .where(eq(organizationUsage.organizationId, organizationId));
    }
  },

  /**
   * Fetches complete plan, organization, and usage snapshot for an organization.
   */
  async getOrganizationContext(
    organizationId: number,
    memberRole: OrganizationMemberRole = 'owner'
  ): Promise<AccountContext> {
    await this.ensureCurrentAiPeriod(organizationId);

    const [org] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1);

    if (!org) {
      throw new PlanServiceError('Organização não encontrada.', 404, 'ORG_NOT_FOUND');
    }

    let [subRow] = await db
      .select({
        subscription: subscriptions,
        plan: plans,
      })
      .from(subscriptions)
      .innerJoin(plans, eq(subscriptions.planId, plans.id))
      .where(eq(subscriptions.organizationId, organizationId))
      .limit(1);

    if (!subRow) {
      const fallbackPlan = await this.getPlanBySlug(org.type === 'company' ? 'company_pro' : 'personal_free');
      const now = new Date();
      const [createdSub] = await db
        .insert(subscriptions)
        .values({
          organizationId,
          planId: fallbackPlan.id,
          status: 'active',
          currentPeriodStart: now,
          extraStorageBytes: 0,
          extraAiCredits: 0,
        })
        .onConflictDoNothing()
        .returning();
      if (createdSub) {
        subRow = { subscription: createdSub, plan: fallbackPlan };
      } else {
        [subRow] = await db
          .select({ subscription: subscriptions, plan: plans })
          .from(subscriptions)
          .innerJoin(plans, eq(subscriptions.planId, plans.id))
          .where(eq(subscriptions.organizationId, organizationId))
          .limit(1);
      }
    }

    // If the trial or the paid term is over, downgrade its effective entitlements to personal_free until renewed
    let effectivePlan = normalizePlanForCurrentFeatures(subRow.plan);
    let effectiveStatus = subRow.subscription.status;
    const termEnd = subRow.subscription.currentPeriodEnd;
    if (isTermOver(effectiveStatus, termEnd)) {
      effectiveStatus = effectiveStatus === 'canceled' || subRow.subscription.canceledAt ? 'canceled' : 'past_due';
      effectivePlan = await this.getPlanBySlug('personal_free');
    }

    const [usage] = await db
      .select()
      .from(organizationUsage)
      .where(eq(organizationUsage.organizationId, organizationId))
      .limit(1);

    const storageBytesUsed = Number(usage?.storageBytesUsed ?? 0);
    const storageLimitBytes = Number(effectivePlan.storageLimitBytes) + Number(subRow.subscription.extraStorageBytes || 0);
    const aiCreditsUsed = Number(usage?.aiCreditsUsed ?? 0);
    const aiCreditsLimit = 0;

    return {
      accountType: org.type === 'company' ? 'company' : 'personal',
      organization: {
        id: org.id,
        name: org.name,
        slug: org.slug,
        type: org.type === 'company' ? 'company' : 'personal',
        memberRole,
      },
      plan: {
        id: effectivePlan.id,
        slug: effectivePlan.slug,
        name: effectivePlan.name,
        segment: effectivePlan.segment === 'company' ? 'company' : 'personal',
        priceCents: effectivePlan.priceCents,
        billingInterval: effectivePlan.billingInterval,
        maxActiveEvents: effectivePlan.maxActiveEvents,
        maxMembers: effectivePlan.maxMembers,
        retentionDays: effectivePlan.retentionDays,
        features: effectivePlan.features,
      },
      subscription: {
        status: effectiveStatus,
        currentPeriodStart: subRow.subscription.currentPeriodStart,
        currentPeriodEnd: termEnd,
        planSlug: subRow.plan.slug,
        planName: subRow.plan.name,
        canceledAt: subRow.subscription.canceledAt,
        renewable:
          subRow.plan.priceCents > 0 &&
          subRow.subscription.status === 'active' &&
          termEnd !== null &&
          termEnd.getTime() - Date.now() <= RENEWAL_WINDOW_MS,
        extraStorageBytes: Number(subRow.subscription.extraStorageBytes || 0),
        extraAiCredits: 0,
      },
      usage: {
        storageBytesUsed,
        storageLimitBytes,
        aiCreditsUsed,
        aiCreditsLimit,
        aiPeriodStart: usage?.aiPeriodStart ?? new Date(),
        activeEventsCount: Number(usage?.activeEventsCount ?? 0),
        maxActiveEvents: effectivePlan.maxActiveEvents,
      },
    };
  },

  async getAccountContextForUser(userId: number): Promise<AccountContext> {
    const { organizationId, memberRole } = await this.ensureUserOrganization(userId);
    return this.getOrganizationContext(organizationId, memberRole);
  },

  /**
   * Resolves the organization owning an event (linking legacy events without organizationId lazily).
   */
  async resolveEventOrganizationId(eventId: number): Promise<number | null> {
    const [event] = await db
      .select({ id: events.id, userId: events.userId, organizationId: events.organizationId })
      .from(events)
      .where(eq(events.id, eventId))
      .limit(1);

    if (!event) return null;
    if (event.organizationId) return event.organizationId;

    const { organizationId } = await this.ensureUserOrganization(event.userId);
    await db
      .update(events)
      .set({ organizationId })
      .where(and(eq(events.id, event.id), sql`${events.organizationId} IS NULL`));

    return organizationId;
  },

  async getEventContext(eventId: number): Promise<AccountContext | null> {
    const orgId = await this.resolveEventOrganizationId(eventId);
    if (!orgId) return null;
    return this.getOrganizationContext(orgId, 'owner');
  },

  /**
   * Evaluates the plan migration policy before switching an organization's plan.
   * Checks storage capacity, active events cap, team members cap, AI credits carry-over, and feature loss.
   */
  async previewPlanMigration(userId: number, targetPlanSlug: string): Promise<PlanMigrationPreview> {
    const ctx = await this.getAccountContextForUser(userId);
    const targetPlan = await this.getPlanBySlug(targetPlanSlug);

    if (!targetPlan.isActive) {
      throw new PlanServiceError('Este plano não está disponível no momento.', 400, 'PLAN_INACTIVE');
    }

    const targetStorageLimit = Number(targetPlan.storageLimitBytes) + Number(ctx.subscription.extraStorageBytes || 0);
    const targetAiLimit = 0;

    const blockers: Array<{ code: string; message: string }> = [];
    const warnings: Array<{ code: string; message: string }> = [];

    if (targetPlan.slug === 'company_enterprise' && ctx.plan.slug !== 'company_enterprise') {
      blockers.push({
        code: 'ENTERPRISE_CONTACT_REQUIRED',
        message: 'O plano Enterprise exige contratação assistida com nossa equipe comercial.',
      });
    }

    if (ctx.organization.memberRole !== 'owner') {
      blockers.push({
        code: 'ONLY_OWNER_CAN_MIGRATE',
        message: 'Apenas o proprietário do workspace pode migrar de plano.',
      });
    }

    // Rule 1: Storage currently in use cannot exceed destination storage quota
    if (ctx.usage.storageBytesUsed > targetStorageLimit) {
      const excessMb = Math.ceil((ctx.usage.storageBytesUsed - targetStorageLimit) / MB);
      blockers.push({
        code: 'MIGRATION_STORAGE_EXCEEDS_LIMIT',
        message: `O armazenamento ocupado excede o limite do plano ${targetPlan.name} em cerca de ${excessMb} MB. Exclua fotos ou eventos antigos antes de migrar.`,
      });
    }

    // Rule 2: Excess active events will be paused automatically (keeping the most recent ones active)
    const [{ activeCount }] = await db
      .select({ activeCount: sql<number>`count(*)::int` })
      .from(events)
      .where(and(eq(events.organizationId, ctx.organization.id), eq(events.isActive, true)));

    const eventsToPauseCount =
      targetPlan.maxActiveEvents !== null && activeCount > targetPlan.maxActiveEvents
        ? activeCount - targetPlan.maxActiveEvents
        : 0;

    if (eventsToPauseCount > 0) {
      warnings.push({
        code: 'ACTIVE_EVENTS_WILL_BE_PAUSED',
        message: `${eventsToPauseCount} evento(s) ativo(s) mais antigo(s) serão pausados automaticamente para respeitar o limite de ${targetPlan.maxActiveEvents} evento(s) do plano ${targetPlan.name}. As fotos já enviadas permanecem salvas.`,
      });
    }

    // Rule 3: Excess organization members (when downgrading or moving Company -> Personal)
    const [{ memberCount }] = await db
      .select({ memberCount: sql<number>`count(*)::int` })
      .from(organizationMembers)
      .where(eq(organizationMembers.organizationId, ctx.organization.id));

    const targetMaxMembers = targetPlan.maxMembers;
    const membersToRemoveCount =
      targetMaxMembers !== null && memberCount > targetMaxMembers ? memberCount - targetMaxMembers : 0;

    if (membersToRemoveCount > 0) {
      warnings.push({
        code: 'TEAM_MEMBERS_WILL_BE_REMOVED',
        message: `${membersToRemoveCount} colaborador(es) da equipe perderão acesso ao workspace porque o plano ${targetPlan.name} permite até ${targetMaxMembers} membro(s).`,
      });
    }

    // Rule 4: Corporate suite downgrade
    const losesCompanySuite = Boolean(ctx.plan.features.invitations && !targetPlan.features.invitations);
    if (losesCompanySuite) {
      warnings.push({
        code: 'COMPANY_SUITE_LOCKED',
        message: `Os módulos de Convites, Portaria/Check-in, Links de Staff e Relatórios serão bloqueados após a migração para o segmento Pessoal (dados existentes não são apagados).`,
      });
    }

    let direction: PlanMigrationPreview['direction'] = 'lateral';
    if (ctx.plan.slug === targetPlan.slug) {
      direction = 'same';
    } else if (targetStorageLimit > ctx.usage.storageLimitBytes || targetPlan.priceCents > ctx.plan.priceCents) {
      direction = 'upgrade';
    } else if (targetStorageLimit < ctx.usage.storageLimitBytes || targetPlan.priceCents < ctx.plan.priceCents) {
      direction = 'downgrade';
    }

    return {
      allowed: blockers.length === 0,
      fromPlan: {
        slug: ctx.plan.slug,
        name: ctx.plan.name,
        priceCents: ctx.plan.priceCents,
        billingInterval: ctx.plan.billingInterval,
        segment: ctx.plan.segment,
        storageLimitBytes: ctx.usage.storageLimitBytes,
        aiCreditsLimit: ctx.usage.aiCreditsLimit,
        maxActiveEvents: ctx.plan.maxActiveEvents,
        maxMembers: ctx.plan.maxMembers,
      },
      toPlan: {
        slug: targetPlan.slug,
        name: targetPlan.name,
        priceCents: targetPlan.priceCents,
        billingInterval: targetPlan.billingInterval,
        segment: targetPlan.segment === 'company' ? 'company' : 'personal',
        storageLimitBytes: targetStorageLimit,
        aiCreditsLimit: targetAiLimit,
        maxActiveEvents: targetPlan.maxActiveEvents,
        maxMembers: targetPlan.maxMembers,
      },
      losesTermUntil: direction !== 'same' && ctx.subscription.status === 'active' ? ctx.subscription.currentPeriodEnd : null,
      direction,
      blockers,
      warnings,
      effects: {
        storageBytesUsed: ctx.usage.storageBytesUsed,
        targetStorageLimitBytes: targetStorageLimit,
        eventsToPauseCount,
        membersToRemoveCount,
        losesAiModeration: false,
        losesCompanySuite,
        preservesAiUsageInCycle: false,
      },
      policyRules: [
        'Downgrade bloqueado caso o armazenamento em uso ultrapasse a cota do plano de destino.',
        'Eventos ativos acima do novo limite são pausados do mais antigo ao mais novo (sem apagar fotos).',
        'Ao migrar de Empresa para Pessoal, colaboradores extras perdem acesso e recursos corporativos ficam bloqueados.',
      ],
    };
  },

  /**
   * Switches a personal account to an event-company workspace (or back) following the migration policy.
   */
  async switchAccountType(
    userId: number,
    accountType: AccountType,
    companyName?: string,
    acceptPolicy = false
  ): Promise<{ context: AccountContext; migration: { eventsPaused: number; membersRemoved: number } }> {
    const targetPlanSlug = accountType === 'company' ? 'company_pro' : 'personal_free';
    return this.selectPlanForUser(userId, targetPlanSlug, companyName, acceptPolicy);
  },

  /**
   * Allows the authenticated workspace owner to migrate between plans under the migration policy.
   * Automatically aligns accountType/organization.type, pauses excess active events, removes excess
   * members when downgrading, and preserves monthly AI credit consumption.
   */
  async selectPlanForUser(
    userId: number,
    planSlug: string,
    companyName?: string,
    acceptPolicy = false,
    /** Confirmed payment: the plan is valid for one term. Without it, the plan has no end. */
    paid = false
  ): Promise<{ context: AccountContext; migration: { eventsPaused: number; membersRemoved: number } }> {
    const preview = await this.previewPlanMigration(userId, planSlug);

    if (!preview.allowed) {
      const firstBlocker = preview.blockers[0];
      throw new PlanServiceError(
        firstBlocker?.message || 'Migração de plano bloqueada pela política atual.',
        409,
        firstBlocker?.code || 'MIGRATION_BLOCKED'
      );
    }

    const hasImpacts =
      preview.effects.eventsToPauseCount > 0 ||
      preview.effects.membersToRemoveCount > 0 ||
      preview.effects.losesAiModeration ||
      preview.effects.losesCompanySuite;

    if (hasImpacts && !acceptPolicy) {
      throw new PlanServiceError(
        preview.warnings[0]?.message || 'Confirme os impactos da política de migração antes de continuar.',
        409,
        'MIGRATION_CONFIRMATION_REQUIRED'
      );
    }

    const { organizationId, memberRole } = await this.ensureUserOrganization(userId);
    const plan = await this.getPlanBySlug(planSlug);
    const now = new Date();
    const nextType: AccountType = plan.segment === 'company' ? 'company' : 'personal';

    let periodEnd: Date | null = null;
    if (paid) {
      const [current] = await db.select().from(subscriptions).where(eq(subscriptions.organizationId, organizationId)).limit(1);
      const end = current?.currentPeriodEnd ?? null;
      // Paid before the end: the days left are kept. A trial is replaced by the paid term.
      const isEarlyRenewal = current?.planId === plan.id && current.status === 'active' && end !== null && end > now;
      periodEnd = paidTermEnd(plan.billingInterval, isEarlyRenewal ? end : now);
    }

    let eventsPaused = 0;
    let membersRemoved = 0;

    await db.transaction(async (tx) => {
      const orgUpdates: Record<string, any> = { type: nextType, updatedAt: now };
      if (nextType === 'company' && companyName?.trim()) {
        orgUpdates.name = companyName.trim().slice(0, 255);
      }

      await tx.update(organizations).set(orgUpdates).where(eq(organizations.id, organizationId));
      await tx.update(users).set({ accountType: nextType, updatedAt: now }).where(eq(users.id, userId));
      await tx
        .update(subscriptions)
        .set({
          planId: plan.id,
          status: 'active',
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          canceledAt: null,
          cancelReason: null,
          updatedAt: now,
        })
        .where(eq(subscriptions.organizationId, organizationId));

      // Pause oldest active events beyond new plan's maxActiveEvents
      if (plan.maxActiveEvents !== null) {
        const activeRows = await tx
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.organizationId, organizationId), eq(events.isActive, true)))
          .orderBy(desc(events.createdAt), desc(events.id));

        const toPause = activeRows.slice(plan.maxActiveEvents).map((e) => e.id);
        if (toPause.length > 0) {
          await tx
            .update(events)
            .set({ isActive: false, updatedAt: now })
            .where(sql`${events.id} IN (${sql.join(toPause.map((id) => sql`${id}`), sql`, `)})`);
          eventsPaused = toPause.length;
        }
      }

      // Remove excess non-owner team members beyond new plan's maxMembers
      if (plan.maxMembers !== null) {
        const memberRows = await tx
          .select({ id: organizationMembers.id, role: organizationMembers.role })
          .from(organizationMembers)
          .where(and(eq(organizationMembers.organizationId, organizationId), ne(organizationMembers.role, 'owner')))
          .orderBy(asc(organizationMembers.createdAt), asc(organizationMembers.id));

        const allowedNonOwners = Math.max(0, plan.maxMembers - 1);
        const toRemove = memberRows.slice(allowedNonOwners).map((m) => m.id);
        if (toRemove.length > 0) {
          await tx
            .delete(organizationMembers)
            .where(sql`${organizationMembers.id} IN (${sql.join(toRemove.map((id) => sql`${id}`), sql`, `)})`);
          membersRemoved = toRemove.length;
        }
      }

      // Update event retention dates (with a 7-day minimum grace window on downgrades)
      if (plan.retentionDays === null) {
        await tx
          .update(events)
          .set({ expiresAt: null, updatedAt: now })
          .where(eq(events.organizationId, organizationId));
      } else {
        const minGraceDate = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
        const orgEvents = await tx
          .select({ id: events.id, endDate: events.endDate, startDate: events.startDate, eventDate: events.eventDate, createdAt: events.createdAt })
          .from(events)
          .where(eq(events.organizationId, organizationId));
        for (const ev of orgEvents) {
          const anchor = ev.endDate || ev.startDate || ev.eventDate || ev.createdAt || now;
          const computed = new Date(new Date(anchor).getTime() + plan.retentionDays * 24 * 60 * 60 * 1000);
          const nextExpiry = computed > minGraceDate ? computed : minGraceDate;
          await tx.update(events).set({ expiresAt: nextExpiry, updatedAt: now }).where(eq(events.id, ev.id));
        }
      }

      // Update active_events_count in organization_usage (note: aiCreditsUsed is intentionally preserved!)
      const [{ activeCount }] = await tx
        .select({ activeCount: sql<number>`count(*)::int` })
        .from(events)
        .where(and(eq(events.organizationId, organizationId), eq(events.isActive, true)));

      await tx
        .update(organizationUsage)
        .set({ activeEventsCount: Number(activeCount) || 0, updatedAt: now })
        .where(eq(organizationUsage.organizationId, organizationId));
    });

    const context = await this.getOrganizationContext(organizationId, memberRole);
    return { context, migration: { eventsPaused, membersRemoved } };
  },

  /**
   * Administrative / billing update of an organization's plan and add-on quotas.
   */
  async updateOrganizationPlan(
    organizationId: number,
    options: {
      planSlug?: string;
      status?: 'active' | 'past_due' | 'canceled' | 'trialing' | 'manual_grant';
      extraStorageBytes?: number;
      extraAiCredits?: number;
      accountType?: AccountType;
    }
  ): Promise<AccountContext> {
    const now = new Date();
    const [org] = await db.select().from(organizations).where(eq(organizations.id, organizationId)).limit(1);
    if (!org) throw new PlanServiceError('Organização não encontrada.', 404);

    const updates: Record<string, any> = { updatedAt: now };

    if (options.planSlug) {
      const plan = await this.getPlanBySlug(options.planSlug);
      updates.planId = plan.id;
      const derivedType: AccountType = options.accountType || (plan.segment === 'company' ? 'company' : 'personal');
      await db
        .update(organizations)
        .set({ type: derivedType, updatedAt: now })
        .where(eq(organizations.id, organizationId));
      await db
        .update(users)
        .set({ accountType: derivedType, updatedAt: now })
        .where(eq(users.defaultOrganizationId, organizationId));
    } else if (options.accountType) {
      await db
        .update(organizations)
        .set({ type: options.accountType, updatedAt: now })
        .where(eq(organizations.id, organizationId));
      await db
        .update(users)
        .set({ accountType: options.accountType, updatedAt: now })
        .where(eq(users.defaultOrganizationId, organizationId));
    }

    let status = options.status;
    if (!status && options.planSlug) {
      // A plan granted to a subscription that is over must take effect
      const [current] = await db.select().from(subscriptions).where(eq(subscriptions.organizationId, organizationId)).limit(1);
      if (current && (current.canceledAt || isTermOver(current.status, current.currentPeriodEnd))) status = 'manual_grant';
    }
    if (status) {
      updates.status = status;
      updates.canceledAt = status === 'canceled' ? now : null;
      updates.cancelReason = null;
      if (status !== 'trialing') {
        updates.currentPeriodEnd = null;
      }
    }
    if (options.extraStorageBytes !== undefined && Number.isFinite(options.extraStorageBytes)) {
      updates.extraStorageBytes = Math.max(0, Math.floor(options.extraStorageBytes));
    }
    if (options.extraAiCredits !== undefined && Number.isFinite(options.extraAiCredits)) {
      updates.extraAiCredits = Math.max(0, Math.floor(options.extraAiCredits));
    }

    await db
      .update(subscriptions)
      .set(updates)
      .where(eq(subscriptions.organizationId, organizationId));

    return this.getOrganizationContext(organizationId, 'owner');
  },
};

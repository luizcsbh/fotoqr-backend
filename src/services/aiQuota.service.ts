import { eq, sql, and } from 'drizzle-orm';
import { db } from '../config/database.js';
import { aiUsageLogs, organizationUsage } from '../models/schema.js';
import { planService } from './plan.service.js';
import { isModerationEnabled } from './moderation.service.js';

export const AI_QUOTA_EXCEEDED_REASON = 'Limite de análises do plano atingido — foto enviada para aprovação manual';

export interface AiQuotaAvailability {
  enabled: boolean;
  allowed: boolean;
  reason?: string;
  used: number;
  limit: number;
  remaining: number;
}

export const aiQuotaService = {
  /**
   * Checks whether the organization has AI moderation enabled on its plan and remaining credits this cycle.
   * `enabled: false` means the plan does not include AI moderation (e.g. free/personal plans):
   * uploads proceed directly without calling Sightengine and without forcing manual review.
   */
  async checkAvailability(organizationId: number): Promise<AiQuotaAvailability> {
     if (!isModerationEnabled()) {
       return { enabled: false, allowed: false, used: 0, limit: 0, remaining: 0 };
     }

    const ctx = await planService.getOrganizationContext(organizationId);
    const used = ctx.usage.aiCreditsUsed;
    const limit = ctx.usage.aiCreditsLimit;
    const remaining = Math.max(0, limit - used);

    if (!ctx.plan.features.aiModeration) {
      return {
        enabled: false,
        allowed: false,
        used,
        limit,
        remaining: 0,
      };
    }

    if (remaining <= 0) {
      return {
        enabled: true,
        allowed: false,
        reason: AI_QUOTA_EXCEEDED_REASON,
        used,
        limit,
        remaining: 0,
      };
    }

    return { enabled: true, allowed: true, used, limit, remaining };
  },

  /**
   * Atomically consumes 1 AI credit when the moderation provider returned a real decision
   * ('safe', 'flagged', or 'rejected'). Never charges on 'failed' or 'disabled'.
   */
  async consumeCredit(
    organizationId: number,
    eventId: number,
    photoId: number | null,
    outcome: 'safe' | 'flagged' | 'rejected'
  ): Promise<void> {
    if (!isModerationEnabled()) return;

    await planService.ensureCurrentAiPeriod(organizationId);

    await db.transaction(async (tx) => {
      await tx
        .update(organizationUsage)
        .set({
          aiCreditsUsed: sql`${organizationUsage.aiCreditsUsed} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(organizationUsage.organizationId, organizationId));

      await tx.insert(aiUsageLogs).values({
        organizationId,
        eventId,
        photoId,
        provider: 'sightengine',
        operation: 'moderation',
        creditsCharged: 1,
        outcome,
      });
    });
  },

  /**
   * Returns total AI analyses performed for a specific event.
   */
  async getEventAiUsageCount(eventId: number): Promise<number> {
    const [{ total }] = await db
      .select({ total: sql<number>`coalesce(sum(${aiUsageLogs.creditsCharged}), 0)::int` })
      .from(aiUsageLogs)
      .where(and(eq(aiUsageLogs.eventId, eventId), eq(aiUsageLogs.operation, 'moderation')));
    return Number(total) || 0;
  },
};

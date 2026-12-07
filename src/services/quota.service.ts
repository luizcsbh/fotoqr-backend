import { eq, and, sql } from 'drizzle-orm';
import { db } from '../config/database.js';
import { events, organizationUsage, photos } from '../models/schema.js';
import { planService, PlanServiceError } from './plan.service.js';

export class QuotaExceededError extends PlanServiceError {
  constructor(message: string, code: 'STORAGE_QUOTA_EXCEEDED' | 'EVENT_LIMIT_EXCEEDED' | 'AI_QUOTA_EXCEEDED') {
    super(message, code === 'STORAGE_QUOTA_EXCEEDED' ? 413 : 403, code);
    this.name = 'QuotaExceededError';
  }
}

export const quotaService = {
  /**
   * Ensures the organization can create/have another active event under its current plan.
   */
  async assertCanActivateEvent(organizationId: number): Promise<void> {
    const ctx = await planService.getOrganizationContext(organizationId);
    const maxEvents = ctx.usage.maxActiveEvents;
    if (maxEvents === null || maxEvents === undefined) return;

    // Count actual active events from DB to stay exact even after manual deletes/pauses
    const [{ count }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(events)
      .where(and(eq(events.organizationId, organizationId), eq(events.isActive, true)));

    if (count >= maxEvents) {
      throw new QuotaExceededError(
        `Seu plano (${ctx.plan.name}) permite no máximo ${maxEvents} evento(s) ativo(s) simultaneamente. Pause um evento antigo ou faça upgrade.`,
        'EVENT_LIMIT_EXCEEDED'
      );
    }
  },

  /**
   * Re-synchronizes active_events_count and storage_bytes_used from the actual database tables.
   */
  async recalculateUsage(organizationId: number): Promise<void> {
    const [{ activeCount }] = await db
      .select({ activeCount: sql<number>`count(*)::int` })
      .from(events)
      .where(and(eq(events.organizationId, organizationId), eq(events.isActive, true)));

    const [{ totalBytes }] = await db
      .select({
        totalBytes: sql<number>`coalesce(sum(${photos.fileSize} + coalesce(${photos.thumbnailSize}, 0)), 0)::bigint`,
      })
      .from(photos)
      .innerJoin(events, eq(photos.eventId, events.id))
      .where(and(eq(events.organizationId, organizationId), eq(photos.uploadStatus, 'success')));

    await db
      .insert(organizationUsage)
      .values({
        organizationId,
        activeEventsCount: Number(activeCount) || 0,
        storageBytesUsed: Number(totalBytes) || 0,
        aiPeriodStart: new Date(),
        aiCreditsUsed: 0,
      })
      .onConflictDoUpdate({
        target: organizationUsage.organizationId,
        set: {
          activeEventsCount: Number(activeCount) || 0,
          storageBytesUsed: Number(totalBytes) || 0,
          updatedAt: new Date(),
        },
      });
  },

  /**
   * Checks whether the organization still has room for at least `bytesToAdd` without exceeding its quota.
   */
  async hasStorageCapacity(organizationId: number, bytesToAdd = 1): Promise<{ allowed: boolean; remainingBytes: number; limitBytes: number }> {
    const ctx = await planService.getOrganizationContext(organizationId);
    const remainingBytes = Math.max(0, ctx.usage.storageLimitBytes - ctx.usage.storageBytesUsed);
    return {
      allowed: ctx.usage.storageBytesUsed + bytesToAdd <= ctx.usage.storageLimitBytes,
      remainingBytes,
      limitBytes: ctx.usage.storageLimitBytes,
    };
  },

  /**
   * Atomically reserves storage bytes in organization_usage if within limit, and increments event storage_bytes_used.
   * Returns true if reserved, false if quota would be exceeded.
   */
  async reserveStorage(organizationId: number, eventId: number, bytesToAdd: number): Promise<boolean> {
    if (bytesToAdd <= 0) return true;
    const ctx = await planService.getOrganizationContext(organizationId);
    const limitBytes = ctx.usage.storageLimitBytes;

    const updated = await db
      .update(organizationUsage)
      .set({
        storageBytesUsed: sql`${organizationUsage.storageBytesUsed} + ${bytesToAdd}`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(organizationUsage.organizationId, organizationId),
          sql`${organizationUsage.storageBytesUsed} + ${bytesToAdd} <= ${limitBytes}`
        )
      )
      .returning({ storageBytesUsed: organizationUsage.storageBytesUsed });

    if (updated.length === 0) {
      return false;
    }

    await db
      .update(events)
      .set({
        storageBytesUsed: sql`${events.storageBytesUsed} + ${bytesToAdd}`,
        updatedAt: new Date(),
      })
      .where(eq(events.id, eventId));

    return true;
  },

  /**
   * Releases storage bytes when photos or events are deleted.
   */
  async releaseStorage(organizationId: number, eventId: number | null, bytesToRemove: number): Promise<void> {
    if (bytesToRemove <= 0) return;

    await db
      .update(organizationUsage)
      .set({
        storageBytesUsed: sql`GREATEST(0, ${organizationUsage.storageBytesUsed} - ${bytesToRemove})`,
        updatedAt: new Date(),
      })
      .where(eq(organizationUsage.organizationId, organizationId));

    if (eventId) {
      await db
        .update(events)
        .set({
          storageBytesUsed: sql`GREATEST(0, ${events.storageBytesUsed} - ${bytesToRemove})`,
          updatedAt: new Date(),
        })
        .where(eq(events.id, eventId));
    }
  },
};

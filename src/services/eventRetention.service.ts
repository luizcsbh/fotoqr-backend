import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../config/database.js';
import {
  eventRetentionAlerts,
  events,
  eventUsers,
  notifications,
  organizationMembers,
  users,
} from '../models/schema.js';
import { logger } from '../utils/logger.js';
import { deliveryService } from './delivery.service.js';
import { recordAudit } from './audit.service.js';
import { eventService } from './event.service.js';

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
let running = false;

type AlertLevel = 'info' | 'warning' | 'critical';

function getLevel(daysRemaining: number): AlertLevel | null {
  if (daysRemaining <= 1) return 'critical';
  if (daysRemaining <= 7) return 'warning';
  if (daysRemaining <= 15) return 'info';
  return null;
}

export async function processExpiredEventRetention(now: Date = new Date()): Promise<{
  alerts: number;
  deleted: number;
}> {
  const stats = { alerts: 0, deleted: 0 };
  if (running) return stats;
  running = true;

  try {
    const withEndDate = await db
      .select()
      .from(events)
      .where(sql`coalesce(${events.endAt}, ${events.endDate}) IS NOT NULL`);

    for (const event of withEndDate) {
      const endDate = event.endAt || event.endDate;
      if (!endDate) continue;

      const deletionAt = new Date(endDate.getTime() + RETENTION_MS);
      if (now >= deletionAt) {
        try {
          const result = await eventService.purgeEventByRetention(event.id);
          stats.deleted++;
          await recordAudit({
            action: 'EVENT_RETENTION_DELETE',
            entityType: 'event',
            entityId: event.id,
            eventId: event.id,
            eventTitle: event.title,
            description: `Evento "${event.title}" excluído automaticamente após 30 dias do término`,
            metadata: { endDate, deletionAt, photosDeleted: result.photosDeleted, retentionDays: 30 },
          });
        } catch (error) {
          logger.error(`[retention] Falha ao excluir evento ${event.id}:`, error);
        }
        continue;
      }

      const daysRemaining = Math.ceil((deletionAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
      const level = getLevel(daysRemaining);
      if (!level) continue;

      const [alert] = await db
        .insert(eventRetentionAlerts)
        .values({ eventId: event.id, level, deletionAt })
        .onConflictDoNothing()
        .returning({ id: eventRetentionAlerts.id });
      if (!alert) continue;

      const recipientIds = new Set<number>([event.userId]);
      const owner = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, event.userId)).limit(1);
      if (owner[0]) recipientIds.add(owner[0].id);

      if (event.organizationId) {
        const orgAdmins = await db
          .select({ userId: organizationMembers.userId })
          .from(organizationMembers)
          .where(and(
            eq(organizationMembers.organizationId, event.organizationId),
            inArray(organizationMembers.role, ['owner', 'admin'])
          ));
        orgAdmins.forEach((row) => recipientIds.add(row.userId));
      }

      const collaborators = await db
        .select({ userId: eventUsers.userId })
        .from(eventUsers)
        .where(and(eq(eventUsers.eventId, event.id), eq(eventUsers.role, 'admin')));
      collaborators.forEach((row) => recipientIds.add(row.userId));

      const recipients = await db
        .select({ id: users.id, name: users.name, email: users.email })
        .from(users)
        .where(inArray(users.id, [...recipientIds]));

      const levelText = level === 'critical'
        ? 'Ação imediata necessária'
        : level === 'warning'
          ? 'Aviso importante'
          : 'Aviso de retenção';
      const title = `${levelText}: evento "${event.title}" será excluído`;
      const message =
        `O evento "${event.title}" será excluído automaticamente em ${daysRemaining} dia(s), ` +
        `em ${deletionAt.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}. ` +
        'Baixe as fotos e os dados operacionais necessários antes da exclusão; métricas agregadas e contatos com e-mail serão preservados na organização.';

      for (const recipient of recipients) {
        await db.insert(notifications).values({
          userId: recipient.id,
          eventId: event.id,
          type: 'EVENT_RETENTION',
          level,
          title,
          message,
          metadata: { endDate, deletionAt, daysRemaining, retentionDays: 30 },
        });

        if (deliveryService.isEmailConfigured()) {
          await deliveryService.sendMail({
            to: recipient.email,
            subject: title,
            html: `
              <h2>${levelText}</h2>
              <p>Olá, ${recipient.name}.</p>
              <p>${message}</p>
              <p><a href="${process.env.FRONTEND_URL || 'http://localhost:5173'}/dashboard/event/${event.id}">Abrir evento e baixar os dados</a></p>
            `,
          }).catch((error) => logger.error(`[retention] Falha ao enviar e-mail para ${recipient.email}:`, error));
        }
      }

      stats.alerts++;
      logger.warn(`[retention] Alerta ${level} criado para o evento ${event.id}: ${daysRemaining} dia(s) restantes`);
    }
  } catch (error) {
    logger.error('[retention] Falha no processamento automático de retenção:', error);
  } finally {
    running = false;
  }

  return stats;
}

export function startEventRetentionJob(): void {
  setTimeout(() => void processExpiredEventRetention(), 30_000).unref();
  const timer = setInterval(() => void processExpiredEventRetention(), CHECK_INTERVAL_MS);
  timer.unref();
}

import { v4 as uuidv4 } from 'uuid';
import { eq, and, desc, sql, inArray, or } from 'drizzle-orm';
import { db } from '../config/database.js';
import { eventMetricArchives, events, photos, Event, Photo, users, organizationMembers } from '../models/schema.js';
import { validateEventInput } from '../utils/validators.js';
import { generateQRCode } from '../utils/qrcode.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { localStorageService } from './local.storage.service.js';
import { QRCustomization, sanitizeQRCustomization } from '../utils/qrCustomization.js';
import { canAdminEvent, isSuperOrPlatformAdmin } from '../middleware/rbac.js';
import { planService, PlanServiceError } from './plan.service.js';
import { quotaService } from './quota.service.js';
import { aiQuotaService } from './aiQuota.service.js';
import { sanitizeMapsUrl } from '../utils/maps.js';
import { reportService } from './report.service.js';
import { HttpError } from '../utils/httpError.js';
import { MAX_DB_ID } from '../utils/dbErrors.js';

export interface CreateEventDTO {
  title: string;
  description?: string;
  eventDate?: string | Date;
  startDate?: string | Date;
  start_date?: string | Date;
  endDate?: string | Date;
  end_date?: string | Date;
  startAt?: string | Date;
  start_at?: string | Date;
  endAt?: string | Date;
  end_at?: string | Date;
  storageMode?: 'fallback';
  enableDjPlaylist?: boolean;
  enable_dj_playlist?: boolean;
  requirePhotoApproval?: boolean;
  require_photo_approval?: boolean;
}

export interface EventWithQR extends Event {
  qrCodeUrl: string;
  publicUrl: string;
  ownerName?: string | null;
  ownerEmail?: string | null;
  owner_name?: string | null;
  owner_email?: string | null;
}

export interface EventStats {
  eventId: number;
  title: string;
  uuid: string;
  isActive: boolean;
  totalPhotos: number;
  /** Photos waiting for host approval (not counted in totalPhotos) */
  pendingPhotos: number;
  totalStorageBytes: number;
  storageMode: string;
  providersBreakdown: Record<string, number>;
  latestUpload: Date | null;
  aiAnalysesCount?: number;
  storageLimitBytes?: number;
  orgStorageUsedBytes?: number;
  aiCreditsUsed?: number;
  aiCreditsLimit?: number;
  hideAds?: boolean;
}

/** Values accepted for events.status (an event may also keep the value it already has). */
const EVENT_STATUSES = ['published'];

export class EventService {
  /**
   * Creates a new photo album event.
   */
  async createEvent(userId: number, data: CreateEventDTO): Promise<EventWithQR> {
    const validation = validateEventInput(data);
    if (!validation.valid) {
      throw new HttpError(validation.errors.join(' '), 400);
    }

    const { organizationId } = await planService.ensureUserOrganization(userId);
    await quotaService.assertCanActivateEvent(organizationId);
    const ctx = await planService.getOrganizationContext(organizationId);

    const wantsDj = Boolean(data.enableDjPlaylist ?? data.enable_dj_playlist ?? false);
    if (wantsDj && !ctx.plan.features.djPlaylist) {
      throw new PlanServiceError(
        `A playlist de DJ não está incluída no plano ${ctx.plan.name}. Faça upgrade para ativar.`,
        403,
        'FEATURE_NOT_IN_PLAN'
      );
    }

    const wantsPhotoApproval = Boolean(data.requirePhotoApproval ?? data.require_photo_approval ?? false);
    if (wantsPhotoApproval && !ctx.plan.features.manualPhotoReview) {
      throw new PlanServiceError(
        'A aprovação manual das fotos não está disponível no plano atual. Faça upgrade para ativá-la.',
        403,
        'FEATURE_NOT_IN_PLAN'
      );
    }

    const uuid = uuidv4();
    const storageMode = 'fallback';

    // Same aliases validateEventInput accepts
    const rawStart = data.startDate || data.start_date || data.startAt || data.start_at || data.eventDate;
    const rawEnd = data.endDate || data.end_date || data.endAt || data.end_at;
    const startDate = rawStart ? new Date(rawStart) : null;
    const endDate = rawEnd ? new Date(rawEnd) : null;
    const eventDate = startDate || (data.eventDate ? new Date(data.eventDate) : null);

    let expiresAt: Date | null = null;
    if (ctx.plan.retentionDays) {
      const anchor = endDate || startDate || eventDate || new Date();
      expiresAt = new Date(anchor.getTime() + ctx.plan.retentionDays * 24 * 60 * 60 * 1000);
    }

    const [newEvent] = await db
      .insert(events)
      .values({
        uuid,
        userId,
        organizationId,
        title: data.title.trim(),
        description: data.description ? data.description.trim() : null,
        eventDate,
        startDate,
        endDate,
        expiresAt,
        storageMode,
        isActive: true,
        enableDjPlaylist: wantsDj,
        requirePhotoApproval: wantsPhotoApproval,
        photoCount: 0,
        storageBytesUsed: 0,
      })
      .returning();

    await quotaService.recalculateUsage(organizationId);

    const publicUrl = `${env.FRONTEND_URL}/e/${uuid}`;
    const qrCodeUrl = await generateQRCode(publicUrl);

    logger.info(`Novo evento criado: "${newEvent.title}" (UUID: ${uuid}) pelo usuário ID ${userId} (org ${organizationId})`);

    return {
      ...newEvent,
      publicUrl,
      qrCodeUrl,
    };
  }

  /**
   * Updates an existing event, strictly preserving its immutable UUID and public QR Code.
   */
  async updateEvent(
    identifier: string | number,
    userId: number,
    data: any,
    role?: string,
    email?: string
  ): Promise<EventWithQR> {
    const isSuper = isSuperOrPlatformAdmin(role, email);
    const trimmed = String(identifier).trim();

    const isNumeric = /^\d+$/.test(trimmed);
    const existing = await db
      .select()
      .from(events)
      .where(isNumeric ? eq(events.id, Number(trimmed)) : eq(events.uuid, trimmed))
      .limit(1);

    const event = existing[0];
    if (!event) {
      throw new Error('Evento não encontrado.');
    }

    const canManage = await canAdminEvent({ id: userId, role, email }, event.id);
    if (!canManage) {
      throw new HttpError('Você não possui permissão para editar este evento.', 403);
    }

    if (data.title !== undefined) {
      if (typeof data.title !== 'string' || data.title.trim().length === 0) {
        throw new HttpError('O título do evento é obrigatório.', 400);
      }
      if (data.title.trim().length < 2) {
        throw new HttpError('O título do evento deve ter pelo menos 2 caracteres.', 400);
      }
      if (data.title.trim().length > 255) {
        throw new HttpError('O título do evento deve ter no máximo 255 caracteres.', 400);
      }
    }
    if (data.description !== undefined && data.description !== null) {
      if (typeof data.description !== 'string') {
        throw new HttpError('A descrição deve ser um texto válido.', 400);
      }
      if (data.description.length > 2000) {
        throw new HttpError('A descrição deve ter no máximo 2000 caracteres.', 400);
      }
    }
    if (data.status !== undefined && data.status !== event.status && !EVENT_STATUSES.includes(data.status)) {
      throw new HttpError('Status do evento inválido.', 400);
    }
    if (data.capacity) {
      const capacity = Number(data.capacity);
      if (!Number.isInteger(capacity) || capacity < 0 || capacity > MAX_DB_ID) {
        throw new HttpError('A capacidade do evento deve ser um número inteiro válido.', 400);
      }
    }

    const updatePayload: Record<string, any> = {
      updatedAt: new Date(),
    };

    if (data.title !== undefined) {
      updatePayload.title = String(data.title).trim();
    }
    if (data.description !== undefined) {
      updatePayload.description = data.description ? String(data.description).trim() : null;
    }
    if (data.category !== undefined) {
      updatePayload.category = data.category ? String(data.category).trim() : null;
    }
    if (data.location !== undefined) {
      updatePayload.location = data.location ? String(data.location).trim() : null;
    }
    const rawMapsUrl = data.locationMapsUrl ?? data.location_maps_url;
    if (rawMapsUrl !== undefined) {
      updatePayload.locationMapsUrl = sanitizeMapsUrl(rawMapsUrl);
    }
    if (data.capacity !== undefined) {
      updatePayload.capacity = data.capacity ? Number(data.capacity) : null;
    }
    if (data.status !== undefined) {
      updatePayload.status = String(data.status);
    }
    if (data.maxEntriesPerInvitation !== undefined || data.max_entries_per_invitation !== undefined) {
      updatePayload.maxEntriesPerInvitation = Number(data.maxEntriesPerInvitation ?? data.max_entries_per_invitation) || 1;
    }

    const rawStart = data.startAt ?? data.start_at ?? data.startDate ?? data.start_date ?? data.eventDate ?? data.event_date;
    if (rawStart !== undefined) {
      const parsed = rawStart ? new Date(rawStart) : null;
      if (parsed && isNaN(parsed.getTime())) {
        throw new HttpError('A data/hora de início do evento é inválida.', 400);
      }
      updatePayload.startAt = parsed;
      updatePayload.startDate = parsed;
      updatePayload.eventDate = parsed;
    }

    const rawEnd = data.endAt ?? data.end_at ?? data.endDate ?? data.end_date;
    if (rawEnd !== undefined) {
      const parsed = rawEnd ? new Date(rawEnd) : null;
      if (!parsed || isNaN(parsed.getTime())) {
        throw new HttpError('A data e hora de término do evento são obrigatórias e devem ser válidas.', 400);
      }
      updatePayload.endAt = parsed;
      updatePayload.endDate = parsed;
    } else {
      const existingEnd = event.endAt || event.endDate;
      if (!existingEnd) {
        throw new HttpError('A data e hora de término do evento são obrigatórias.', 400);
      }
    }
    if (rawStart !== undefined || rawEnd !== undefined) {
      const start = rawStart !== undefined ? updatePayload.startAt : event.startAt || event.startDate;
      const end = rawEnd !== undefined ? updatePayload.endAt : event.endAt || event.endDate;
      if (start && end && end < start) {
        throw new HttpError('A data/hora de término não pode ser anterior à data/hora de início.', 400);
      }
    }

    // The edit form always sends the current values, so plan limits only apply when something is turned on
    const orgId = event.organizationId ?? (await planService.resolveEventOrganizationId(event.id));
    const isActive = data.isActive ?? data.is_active;
    if (isActive !== undefined && isActive !== null) {
      if (typeof isActive !== 'boolean') {
        throw new HttpError('O campo "isActive" deve ser verdadeiro ou falso.', 400);
      }
      if (isActive && !event.isActive && orgId) {
        await quotaService.assertCanActivateEvent(orgId);
      }
      updatePayload.isActive = isActive;
    }
    const enableDjPlaylist = data.enableDjPlaylist ?? data.enable_dj_playlist;
    if (enableDjPlaylist !== undefined && enableDjPlaylist !== null) {
      if (typeof enableDjPlaylist !== 'boolean') {
        throw new HttpError('O campo "enableDjPlaylist" deve ser verdadeiro ou falso.', 400);
      }
      if (enableDjPlaylist && !event.enableDjPlaylist && !isSuper) {
        const ctx = await planService.getEventContext(event.id);
        if (ctx && !ctx.plan.features.djPlaylist) {
          throw new PlanServiceError(
            `A playlist de DJ não está incluída no plano ${ctx.plan.name}. Faça upgrade para ativar.`,
            403,
            'FEATURE_NOT_IN_PLAN'
          );
        }
      }
      updatePayload.enableDjPlaylist = enableDjPlaylist;
    }
    if (data.requirePhotoApproval !== undefined || data.require_photo_approval !== undefined) {
      const requirePhotoApproval = Boolean(data.requirePhotoApproval ?? data.require_photo_approval);
      if (requirePhotoApproval) {
        const organizationId = event.organizationId ?? (await planService.resolveEventOrganizationId(event.id));
        const ctx = organizationId ? await planService.getOrganizationContext(organizationId) : null;
        if (!ctx?.plan.features.manualPhotoReview) {
          throw new PlanServiceError(
            'A aprovação manual das fotos não está disponível no plano atual. Faça upgrade para ativá-la.',
            403,
            'FEATURE_NOT_IN_PLAN'
          );
        }
      }
      updatePayload.requirePhotoApproval = requirePhotoApproval;
    }
    if (data.enableMessageWall !== undefined || data.enable_message_wall !== undefined) {
      const enableMessageWall = Boolean(data.enableMessageWall ?? data.enable_message_wall);
      if (enableMessageWall) {
        const organizationId = event.organizationId ?? (await planService.resolveEventOrganizationId(event.id));
        const ctx = organizationId ? await planService.getOrganizationContext(organizationId) : null;
        if (!ctx?.plan.features.messageWall) {
          throw new PlanServiceError(
            'O mural de recados não está disponível no plano atual. Faça upgrade para ativá-lo.',
            403,
            'FEATURE_NOT_IN_PLAN'
          );
        }
      }
      updatePayload.enableMessageWall = enableMessageWall;
    }
    if (data.invitationTemplate !== undefined || data.invitation_template !== undefined) {
      updatePayload.invitationTemplate = data.invitationTemplate ?? data.invitation_template ?? null;
    }

    // Notice: uuid is explicitly NOT updated, guaranteeing the same QR Code, URL, and tokens stay unchanged
    const [updatedEvent] = await db
      .update(events)
      .set(updatePayload)
      .where(eq(events.id, event.id))
      .returning();

    if (orgId && updatedEvent.isActive !== event.isActive) {
      await quotaService.recalculateUsage(orgId);
    }

    logger.info(`Evento ID ${event.id} atualizado com sucesso. UUID e QR Code mantidos intactos (${event.uuid})`);
    return this.withQRCode(updatedEvent);
  }

  /**
   * Retrieves an event by its public UUID or numeric ID.
   * Numeric IDs are sequential and guessable, so they only resolve for the event owner or super admin;
   * anonymous access must use the public UUID.
   */
  async getEventByIdOrUuid(identifier: string | number, userId?: number, role?: string, email?: string): Promise<EventWithQR | null> {
    const trimmed = String(identifier).trim();

    if (!/^\d+$/.test(trimmed)) {
      return this.getEventByUuid(trimmed);
    }

    // Without a user there is no permission to check: answer as if the event did not exist
    const numericId = Number(trimmed);
    if (!userId || numericId > MAX_DB_ID) return null;

    const [event] = await db
      .select()
      .from(events)
      .where(eq(events.id, numericId))
      .limit(1);

    if (!event) return null;

    const allowed = await canAdminEvent({ id: userId, role, email }, event.id);
    if (!allowed) return null;

    return this.withQRCode(event);
  }

  /**
   * Retrieves an event by its public UUID.
   */
  async getEventByUuid(uuid: string): Promise<EventWithQR | null> {
    const [event] = await db.select().from(events).where(eq(events.uuid, uuid.trim())).limit(1);
    return event ? this.withQRCode(event) : null;
  }

  private async withQRCode(event: Event): Promise<EventWithQR> {
    const publicUrl = `${env.FRONTEND_URL}/e/${event.uuid}`;
    const qrCodeUrl = await generateQRCode(publicUrl);

    return {
      ...event,
      publicUrl,
      qrCodeUrl,
    };
  }

  /**
   * Lists all events owned by a specific authenticated user (or all platform events if super admin).
   */
  async getUserEvents(userId: number, role?: string, email?: string): Promise<EventWithQR[]> {
    const isSuper = isSuperOrPlatformAdmin(role, email);

    let memberOrgIds: number[] = [];
    if (!isSuper) {
      const memberships = await db
        .select({ organizationId: organizationMembers.organizationId })
        .from(organizationMembers)
        .where(eq(organizationMembers.userId, userId));
      memberOrgIds = memberships.map((m) => m.organizationId);
    }

    const nonSuperFilter =
      memberOrgIds.length > 0
        ? or(eq(events.userId, userId), inArray(events.organizationId, memberOrgIds))
        : eq(events.userId, userId);

    const userEvents = await (isSuper
      ? db
          .select({
            event: events,
            ownerName: users.name,
            ownerEmail: users.email,
          })
          .from(events)
          .leftJoin(users, eq(events.userId, users.id))
          .orderBy(desc(events.createdAt))
      : db
          .select({
            event: events,
            ownerName: sql<string | null>`NULL`,
            ownerEmail: sql<string | null>`NULL`,
          })
          .from(events)
          .where(nonSuperFilter)
          .orderBy(desc(events.createdAt)));

    const eventsWithQR = await Promise.all(
      userEvents.map(async (row) => {
        const ev = row.event;
        const publicUrl = `${env.FRONTEND_URL}/e/${ev.uuid}`;
        const qrCodeUrl = await generateQRCode(publicUrl);
        return {
          ...ev,
          publicUrl,
          qrCodeUrl,
          ownerName: row.ownerName || null,
          ownerEmail: row.ownerEmail || null,
          owner_name: row.ownerName || null,
          owner_email: row.ownerEmail || null,
        };
      })
    );

    return eventsWithQR;
  }

  /**
   * Toggles the active status of an event (enabling or pausing photo uploads).
   */
  async toggleEventActive(eventId: number, userId: number, role?: string, email?: string): Promise<Event> {
    const allowed = await canAdminEvent({ id: userId, role, email }, eventId);
    const [event] = allowed
      ? await db.select().from(events).where(eq(events.id, eventId)).limit(1)
      : [];

    if (!event) {
      throw new Error('Evento não encontrado ou acesso não autorizado.');
    }

    const nextActive = !event.isActive;
    const orgId = event.organizationId ?? (await planService.resolveEventOrganizationId(event.id));
    if (nextActive && orgId) {
      await quotaService.assertCanActivateEvent(orgId);
    }

    const [updatedEvent] = await db
      .update(events)
      .set({
        isActive: nextActive,
        updatedAt: new Date(),
      })
      .where(eq(events.id, eventId))
      .returning();

    if (orgId) {
      await quotaService.recalculateUsage(orgId);
    }

    logger.info(`Status do evento ${eventId} alterado para isActive=${updatedEvent.isActive}`);
    return updatedEvent;
  }

  /**
   * Turns the guests' DJ song request playlist on or off (toggles when `enabled` is omitted).
   */
  async setDjPlaylistEnabled(eventId: number, userId: number, enabled?: boolean, role?: string, email?: string): Promise<Event> {
    const allowed = await canAdminEvent({ id: userId, role, email }, eventId);
    const [event] = allowed
      ? await db.select().from(events).where(eq(events.id, eventId)).limit(1)
      : [];

    if (!event) {
      throw new Error('Evento não encontrado ou acesso não autorizado.');
    }

    const nextEnabled = enabled ?? !event.enableDjPlaylist;
    if (nextEnabled && !isSuperOrPlatformAdmin(role, email)) {
      const ctx = await planService.getEventContext(event.id);
      if (ctx && !ctx.plan.features.djPlaylist) {
        throw new PlanServiceError(
          `A playlist de DJ não está incluída no plano ${ctx.plan.name}. Faça upgrade para ativar.`,
          403,
          'FEATURE_NOT_IN_PLAN'
        );
      }
    }

    const [updatedEvent] = await db
      .update(events)
      .set({
        enableDjPlaylist: nextEnabled,
        updatedAt: new Date(),
      })
      .where(eq(events.id, eventId))
      .returning();

    logger.info(`Playlist do DJ do evento ${eventId} alterada para enableDjPlaylist=${updatedEvent.enableDjPlaylist}`);
    return updatedEvent;
  }

  /**
   * Turns host review of guest photos on or off (toggles when `enabled` is omitted).
   * Photos already waiting stay pending until the owner approves or deletes them.
   */
  async setPhotoApprovalRequired(eventId: number, userId: number, enabled?: boolean, role?: string, email?: string): Promise<Event> {
    const allowed = await canAdminEvent({ id: userId, role, email }, eventId);
    const [event] = allowed
      ? await db.select().from(events).where(eq(events.id, eventId)).limit(1)
      : [];

    if (!event) {
      throw new Error('Evento não encontrado ou acesso não autorizado.');
    }

    const nextEnabled = enabled ?? !event.requirePhotoApproval;
    if (nextEnabled) {
      const organizationId = event.organizationId ?? (await planService.resolveEventOrganizationId(event.id));
      const ctx = organizationId ? await planService.getOrganizationContext(organizationId) : null;
      if (!ctx?.plan.features.manualPhotoReview) {
        throw new PlanServiceError(
          'A aprovação manual das fotos não está disponível no plano atual. Faça upgrade para ativá-la.',
          403,
          'FEATURE_NOT_IN_PLAN'
        );
      }
    }

    const [updatedEvent] = await db
      .update(events)
      .set({
        requirePhotoApproval: nextEnabled,
        updatedAt: new Date(),
      })
      .where(eq(events.id, eventId))
      .returning();

    logger.info(`Aprovação de fotos do evento ${eventId} alterada para requirePhotoApproval=${updatedEvent.requirePhotoApproval}`);
    return updatedEvent;
  }

  /**
   * Saves the owner's QR code / table card design for the event (validated, known fields only).
   */
  async saveQRCustomization(eventId: number, userId: number, input: unknown, role?: string, email?: string): Promise<QRCustomization> {
    const qrCustomization = sanitizeQRCustomization(input);
    const allowed = await canAdminEvent({ id: userId, role, email }, eventId);
    if (!allowed) {
      throw new Error('Evento não encontrado ou acesso não autorizado.');
    }

    const [updatedEvent] = await db
      .update(events)
      .set({ qrCustomization, updatedAt: new Date() })
      .where(eq(events.id, eventId))
      .returning({ qrCustomization: events.qrCustomization });

    if (!updatedEvent) {
      throw new Error('Evento não encontrado ou acesso não autorizado.');
    }
    return updatedEvent.qrCustomization!;
  }

  /**
   * Deletes an event together with every photo uploaded to it (database rows and stored files).
   */
  async purgeEventByRetention(eventId: number): Promise<{ event: Event; photosDeleted: number }> {
    const [event] = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
    if (!event) {
      throw new Error('Evento não encontrado.');
    }
    const organizationId = event.organizationId ?? await planService.resolveEventOrganizationId(eventId);
    if (!organizationId) throw new Error('Não foi possível identificar a organização do evento para arquivar suas métricas.');
    const metrics = await reportService.getEventMetricsSnapshot(eventId);

    const deletedPhotos = await db.transaction(async (tx) => {
      await tx.execute(sql`
        INSERT INTO organization_marketing_contacts (
          organization_id, name, email, email_normalized, source_event_id, source_event_title
        )
        SELECT
          ${organizationId}, left(trim(name), 255), left(trim(email), 255), lower(trim(email)), ${event.id}, ${event.title}
        FROM event_guests
        WHERE event_id = ${event.id} AND email IS NOT NULL AND trim(email) <> ''
        ON CONFLICT (organization_id, email_normalized) DO UPDATE SET
          name = EXCLUDED.name,
          email = EXCLUDED.email,
          source_event_id = EXCLUDED.source_event_id,
          source_event_title = EXCLUDED.source_event_title,
          updated_at = NOW()
      `);
      await tx.insert(eventMetricArchives).values({
        organizationId,
        sourceEventId: event.id,
        eventTitle: event.title,
        eventDate: event.endAt ?? event.endDate ?? event.startAt ?? event.startDate ?? event.eventDate,
        category: event.category,
        metrics,
      }).onConflictDoNothing();
      const removed = await tx
        .delete(photos)
        .where(eq(photos.eventId, eventId))
        .returning({
          storageProvider: photos.storageProvider,
          storagePath: photos.storagePath,
          fileSize: photos.fileSize,
          thumbnailSize: photos.thumbnailSize,
        });
      await tx.delete(events).where(eq(events.id, eventId));
      return removed;
    });

    if (organizationId) {
      const freedBytes = deletedPhotos.reduce(
        (sum, photo) => sum + (Number(photo.fileSize) || 0) + (Number(photo.thumbnailSize) || 0),
        0
      );
      if (freedBytes > 0) {
        await quotaService.releaseStorage(organizationId, null, freedBytes);
      }
      await quotaService.recalculateUsage(organizationId);
    }

    for (const photo of deletedPhotos) {
      if (photo.storageProvider === 'local' || photo.storageProvider === 'supabase') {
        await localStorageService.deletePhoto(photo.storagePath);
      }
    }
    await localStorageService.deleteEventFolder(eventId);

    logger.info(
      `Evento ${eventId} excluído automaticamente pela retenção de 30 dias com ${deletedPhotos.length} foto(s)`
    );
    return { event, photosDeleted: deletedPhotos.length };
  }

  async deleteEvent(
    eventId: number,
    userId: number,
    role?: string,
    email?: string
  ): Promise<{ event: Event; photosDeleted: number }> {
    const allowed = await canAdminEvent({ id: userId, role, email }, eventId);
    const [event] = allowed
      ? await db.select().from(events).where(eq(events.id, eventId)).limit(1)
      : [];

    if (!event) {
      throw new Error('Evento não encontrado ou acesso não autorizado.');
    }
    const organizationId = event.organizationId ?? await planService.resolveEventOrganizationId(eventId);
    if (!organizationId) throw new Error('Não foi possível identificar a organização do evento para arquivar suas métricas.');
    const metrics = await reportService.getEventMetricsSnapshot(eventId);

    // Photos are removed explicitly (not only through ON DELETE CASCADE), in the same transaction as
    // the event, so an event is never deleted while its photos stay behind
    const deletedPhotos = await db.transaction(async (tx) => {
      await tx.execute(sql`
        INSERT INTO organization_marketing_contacts (
          organization_id, name, email, email_normalized, source_event_id, source_event_title
        )
        SELECT
          ${organizationId}, left(trim(name), 255), left(trim(email), 255), lower(trim(email)), ${event.id}, ${event.title}
        FROM event_guests
        WHERE event_id = ${event.id} AND email IS NOT NULL AND trim(email) <> ''
        ON CONFLICT (organization_id, email_normalized) DO UPDATE SET
          name = EXCLUDED.name,
          email = EXCLUDED.email,
          source_event_id = EXCLUDED.source_event_id,
          source_event_title = EXCLUDED.source_event_title,
          updated_at = NOW()
      `);
      await tx.insert(eventMetricArchives).values({
        organizationId,
        sourceEventId: event.id,
        eventTitle: event.title,
        eventDate: event.endAt ?? event.endDate ?? event.startAt ?? event.startDate ?? event.eventDate,
        category: event.category,
        metrics,
      }).onConflictDoNothing();
      const removed = await tx
        .delete(photos)
        .where(eq(photos.eventId, eventId))
        .returning({
          storageProvider: photos.storageProvider,
          storagePath: photos.storagePath,
          fileSize: photos.fileSize,
          thumbnailSize: photos.thumbnailSize,
        });
      await tx.delete(events).where(eq(events.id, eventId));
      return removed;
    });

    if (organizationId) {
      const freedBytes = deletedPhotos.reduce(
        (sum, p) => sum + (Number(p.fileSize) || 0) + (Number(p.thumbnailSize) || 0),
        0
      );
      if (freedBytes > 0) {
        await quotaService.releaseStorage(organizationId, null, freedBytes);
      }
      await quotaService.recalculateUsage(organizationId);
    }

    // Files kept outside the database (local disk) go after the commit; a leftover file is harmless,
    // a photo row without its event is not
    for (const photo of deletedPhotos) {
      if (photo.storageProvider === 'local' || photo.storageProvider === 'supabase') {
        await localStorageService.deletePhoto(photo.storagePath);
      }
    }
    await localStorageService.deleteEventFolder(eventId);

    logger.info(
      `Evento ${eventId} excluído pelo usuário ID ${userId} (role: ${role || 'user'}) com ${deletedPhotos.length} foto(s)`
    );
    return { event, photosDeleted: deletedPhotos.length };
  }

  /**
   * Computes statistics for a given event.
   */
  async getEventStats(eventId: number, userId: number, role?: string, email?: string): Promise<EventStats> {
    const allowed = await canAdminEvent({ id: userId, role, email }, eventId);
    const [event] = allowed
      ? await db.select().from(events).where(eq(events.id, eventId)).limit(1)
      : [];

    if (!event) {
      throw new Error('Evento não encontrado ou acesso não autorizado.');
    }

    // Aggregate storage bytes and counts
    const [aggregate] = await db
      .select({
        totalPhotos: sql<number>`count(*)::int`,
        totalBytes: sql<number>`coalesce(sum(${photos.fileSize} + coalesce(${photos.thumbnailSize}, 0)), 0)::bigint`,
        latestUpload: sql<Date | null>`max(${photos.uploadedAt})`,
      })
      .from(photos)
      .where(
        and(eq(photos.eventId, eventId), eq(photos.uploadStatus, 'success'), eq(photos.reviewStatus, 'approved'))
      );

    const [pending] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(photos)
      .where(
        and(eq(photos.eventId, eventId), eq(photos.uploadStatus, 'success'), eq(photos.reviewStatus, 'pending'))
      );

    // Breakdown by storage provider
    const breakdownRows = await db
      .select({
        provider: photos.storageProvider,
        count: sql<number>`count(*)::int`,
      })
      .from(photos)
      .where(
        and(eq(photos.eventId, eventId), eq(photos.uploadStatus, 'success'), eq(photos.reviewStatus, 'approved'))
      )
      .groupBy(photos.storageProvider);

    const providersBreakdown: Record<string, number> = {};
    for (const row of breakdownRows) {
      providersBreakdown[row.provider] = row.count;
    }

    const [eventCtx, aiAnalysesCount] = await Promise.all([
      planService.getEventContext(event.id).catch(() => null),
      aiQuotaService.getEventAiUsageCount(event.id).catch(() => 0),
    ]);

    return {
      eventId: event.id,
      title: event.title,
      uuid: event.uuid,
      isActive: event.isActive,
      totalPhotos: aggregate?.totalPhotos || 0,
      pendingPhotos: pending?.count || 0,
      totalStorageBytes: Number(aggregate?.totalBytes || 0),
      storageMode: event.storageMode,
      providersBreakdown,
      latestUpload: aggregate?.latestUpload || null,
      aiAnalysesCount,
      ...(eventCtx && {
        storageLimitBytes: eventCtx.usage.storageLimitBytes,
        orgStorageUsedBytes: eventCtx.usage.storageBytesUsed,
        aiCreditsUsed: eventCtx.usage.aiCreditsUsed,
        aiCreditsLimit: eventCtx.usage.aiCreditsLimit,
        hideAds: eventCtx.plan.features.hideAds,
      }),
    };
  }
}

export const eventService = new EventService();
export default eventService;

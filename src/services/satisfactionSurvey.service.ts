import crypto from 'node:crypto';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { db } from '../config/database.js';
import {
  eventCheckins,
  eventGuests,
  eventInvitations,
  eventSurveyCriteria,
  eventSurveyDeliveries,
  eventSurveyLinks,
  eventSurveyRatings,
  eventSurveyResponses,
  events,
  invitationDeliveries,
} from '../models/schema.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { escapeHtml } from '../utils/html.js';
import { planService } from './plan.service.js';
import { deliveryService } from './delivery.service.js';
import { invitationService } from './invitation.service.js';
import { logAuditEvent } from './audit.service.js';
import { storedCandidates } from '../utils/encryption.js';

const DEFAULT_CRITERIA = [
  'Recepção',
  'Serviço de garçons',
  'Banda musical',
  'DJ',
  'Segurança',
  'Buffet',
  'Decoração',
  'Limpeza',
];
const SURVEY_DELAY_MS = 5 * 24 * 60 * 60 * 1000;
const BATCH_SIZE = 200;
let processing = false;

type SurveyChannel = 'email' | 'whatsapp';

export class SatisfactionSurveyService {
  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token.trim()).digest('hex');
  }

  private tokenCandidates(token: string): string[] {
    const clean = token.trim();
    return Array.from(new Set([
      clean,
      clean.toLowerCase(),
      clean.toUpperCase(),
      this.hashToken(clean),
      this.hashToken(clean.toLowerCase()),
    ])).flatMap((value) => storedCandidates(value, 'event_survey_links.token_hash'));
  }

  private isEligibleContext(context: Awaited<ReturnType<typeof planService.getEventContext>>): boolean {
    return Boolean(
      context &&
        context.organization.type === 'company' &&
        context.plan.features.satisfactionSurvey &&
        ['active', 'manual_grant'].includes(context.subscription.status)
    );
  }

  private async ensureEligibleEvent(eventId: number) {
    const context = await planService.getEventContext(eventId);
    if (!this.isEligibleContext(context)) {
      throw Object.assign(new Error('Pesquisas de satisfação estão disponíveis somente nos planos Empresa com assinatura ativa.'), {
        statusCode: 403,
      });
    }
    return context;
  }

  private async ensureDefaultCriteria(eventId: number): Promise<void> {
    const [existing] = await db
      .select({ id: eventSurveyCriteria.id })
      .from(eventSurveyCriteria)
      .where(eq(eventSurveyCriteria.eventId, eventId))
      .limit(1);
    if (existing) return;

    for (let position = 0; position < DEFAULT_CRITERIA.length; position++) {
      await db
        .insert(eventSurveyCriteria)
        .values({ eventId, title: DEFAULT_CRITERIA[position], position, active: true })
        .onConflictDoNothing();
    }
  }

  async getOwnerSurvey(eventId: number) {
    await this.ensureEligibleEvent(eventId);
    await this.ensureDefaultCriteria(eventId);

    const [event] = await db
      .select({ configured: events.satisfactionSurveyConfigured })
      .from(events)
      .where(eq(events.id, eventId))
      .limit(1);

    const criteria = await db
      .select()
      .from(eventSurveyCriteria)
      .where(eq(eventSurveyCriteria.eventId, eventId))
      .orderBy(eventSurveyCriteria.position, eventSurveyCriteria.id);

    const ratings = await db
      .select({
        criterionId: eventSurveyCriteria.id,
        title: eventSurveyCriteria.title,
        active: eventSurveyCriteria.active,
        average: sql<number>`coalesce(avg(${eventSurveyRatings.rating}), 0)`,
        count: sql<number>`count(${eventSurveyRatings.id})`,
      })
      .from(eventSurveyCriteria)
      .leftJoin(eventSurveyRatings, eq(eventSurveyRatings.criterionId, eventSurveyCriteria.id))
      .where(eq(eventSurveyCriteria.eventId, eventId))
      .groupBy(eventSurveyCriteria.id)
      .orderBy(eventSurveyCriteria.position, eventSurveyCriteria.id);

    const total = await db
      .select({ count: sql<number>`count(*)` })
      .from(eventSurveyResponses)
      .innerJoin(eventSurveyLinks, eq(eventSurveyResponses.surveyLinkId, eventSurveyLinks.id))
      .where(eq(eventSurveyLinks.eventId, eventId));

    const comments = await db
      .select({
        comment: eventSurveyResponses.comment,
        submittedAt: eventSurveyResponses.submittedAt,
      })
      .from(eventSurveyResponses)
      .innerJoin(eventSurveyLinks, eq(eventSurveyResponses.surveyLinkId, eventSurveyLinks.id))
      .where(and(eq(eventSurveyLinks.eventId, eventId), sql`${eventSurveyResponses.comment} IS NOT NULL AND ${eventSurveyResponses.comment} <> ''`))
      .orderBy(sql`${eventSurveyResponses.submittedAt} DESC`)
      .limit(50);

    const deliveryStatuses = await db
      .select({
        status: eventSurveyDeliveries.status,
        count: sql<number>`count(*)`,
      })
      .from(eventSurveyDeliveries)
      .innerJoin(eventSurveyLinks, eq(eventSurveyDeliveries.surveyLinkId, eventSurveyLinks.id))
      .where(eq(eventSurveyLinks.eventId, eventId))
      .groupBy(eventSurveyDeliveries.status);

    return {
      configured: Boolean(event?.configured),
      criteria,
      results: {
        totalResponses: Number(total[0]?.count ?? 0),
        deliveryStatuses: deliveryStatuses.map((status) => ({
          status: status.status,
          count: Number(status.count),
        })),
        serviceComments: await this.getServiceComments(eventId),
        ratings: ratings.map((rating) => ({
          ...rating,
          average: Number(rating.average),
          count: Number(rating.count),
        })),
        comments,
      },
    };
  }

  async createEarlySurveyLink(eventId: number, guestName: string, userId: number, ipAddress?: string) {
    await this.ensureEligibleEvent(eventId);
    const [event] = await db
      .select({ configured: events.satisfactionSurveyConfigured })
      .from(events)
      .where(eq(events.id, eventId))
      .limit(1);
    if (!event?.configured) {
      throw Object.assign(new Error('Configure e salve a pesquisa antes de gerar o link.'), { statusCode: 409 });
    }

    const [activeCriterion] = await db
      .select({ id: eventSurveyCriteria.id })
      .from(eventSurveyCriteria)
      .where(and(eq(eventSurveyCriteria.eventId, eventId), eq(eventSurveyCriteria.active, true)))
      .limit(1);
    if (!activeCriterion) {
      throw Object.assign(new Error('Ative ao menos um serviço na pesquisa antes de gerar o link.'), { statusCode: 409 });
    }

    const matchingGuests = await db
      .select({ id: eventGuests.id, name: eventGuests.name })
      .from(eventGuests)
      .where(and(eq(eventGuests.eventId, eventId), eq(eventGuests.name, guestName)))
      .limit(2);
    if (matchingGuests.length === 0) {
      throw Object.assign(new Error('Convidado não encontrado neste evento.'), { statusCode: 404 });
    }
    if (matchingGuests.length > 1) {
      throw Object.assign(new Error('Há mais de um convidado com esse nome. Não foi criado nenhum link.'), { statusCode: 409 });
    }
    const guest = matchingGuests[0];

    const [invitation] = await db
      .select({
        id: eventInvitations.id,
        entryCode: eventInvitations.entryCode,
      })
      .from(eventInvitations)
      .where(and(
        eq(eventInvitations.eventId, eventId),
        eq(eventInvitations.guestId, guest.id),
        ne(eventInvitations.status, 'cancelled')
      ))
      .limit(1);
    if (!invitation) {
      throw Object.assign(new Error('Gere primeiro o convite de entrada deste convidado.'), { statusCode: 409 });
    }

    const [existingLink] = await db
      .select()
      .from(eventSurveyLinks)
      .where(eq(eventSurveyLinks.invitationId, invitation.id))
      .limit(1);
    if (existingLink?.submittedAt) {
      throw Object.assign(new Error('Este convidado já respondeu à pesquisa.'), { statusCode: 409 });
    }

    const now = new Date();
    let surveyLink = existingLink;
    if (surveyLink) {
      [surveyLink] = await db
        .update(eventSurveyLinks)
        .set({ sentAt: now, eligibilityOverride: true })
        .where(eq(eventSurveyLinks.id, surveyLink.id))
        .returning();
    } else {
      const entryCode = invitation.entryCode || await invitationService.ensureEntryCode(invitation.id);
      [surveyLink] = await db
        .insert(eventSurveyLinks)
        .values({
          eventId,
          invitationId: invitation.id,
          guestId: guest.id,
          tokenHash: entryCode,
          scheduledAt: now,
          sentAt: now,
          eligibilityOverride: true,
        })
        .onConflictDoNothing()
        .returning();
      if (!surveyLink) {
        [surveyLink] = await db
          .select()
          .from(eventSurveyLinks)
          .where(eq(eventSurveyLinks.invitationId, invitation.id))
          .limit(1);
      }
    }
    if (!surveyLink) throw new Error('Não foi possível gerar o link da pesquisa.');
    if (surveyLink.submittedAt) {
      throw Object.assign(new Error('Este convidado já respondeu à pesquisa.'), { statusCode: 409 });
    }

    await logAuditEvent(
      eventId,
      userId,
      'SATISFACTION_SURVEY_EARLY_LINK_CREATED',
      'event_survey_links',
      surveyLink.id,
      { guestName: guest.name, eligibilityOverride: true },
      ipAddress
    );

    return {
      guestName: guest.name,
      surveyUrl: `${env.FRONTEND_URL}/avaliar/${surveyLink.tokenHash}`,
      submitted: false,
    };
  }

  private async getServiceComments(eventId: number) {
    return db
      .select({
        criterionId: eventSurveyCriteria.id,
        title: eventSurveyCriteria.title,
        comment: eventSurveyRatings.comment,
        submittedAt: eventSurveyResponses.submittedAt,
      })
      .from(eventSurveyRatings)
      .innerJoin(eventSurveyCriteria, eq(eventSurveyCriteria.id, eventSurveyRatings.criterionId))
      .innerJoin(eventSurveyResponses, eq(eventSurveyResponses.id, eventSurveyRatings.responseId))
      .innerJoin(eventSurveyLinks, eq(eventSurveyLinks.id, eventSurveyResponses.surveyLinkId))
      .where(and(
        eq(eventSurveyLinks.eventId, eventId),
        sql`${eventSurveyRatings.comment} IS NOT NULL AND ${eventSurveyRatings.comment} <> ''`
      ))
      .orderBy(sql`${eventSurveyResponses.submittedAt} DESC`)
      .limit(50);
  }

  async updateCriteria(eventId: number, input: Array<{ id?: number; title: string; active: boolean }>) {
    await this.ensureEligibleEvent(eventId);
    await this.ensureDefaultCriteria(eventId);

    if (input.length < 1 || input.length > 30 || !input.some((criterion) => criterion.active)) {
      throw Object.assign(new Error('A pesquisa deve ter entre 1 e 30 critérios e ao menos um critério ativo.'), { statusCode: 400 });
    }

    const normalized = input.map((criterion) => ({
      ...criterion,
      title: criterion.title.trim(),
    }));
    if (normalized.some((criterion) => !criterion.title || criterion.title.length > 100)) {
      throw Object.assign(new Error('Cada serviço deve ter entre 1 e 100 caracteres.'), { statusCode: 400 });
    }
    const uniqueTitles = new Set(normalized.map((criterion) => criterion.title.toLocaleLowerCase('pt-BR')));
    if (uniqueTitles.size !== normalized.length) {
      throw Object.assign(new Error('Não é possível cadastrar serviços com nomes repetidos.'), { statusCode: 400 });
    }

    const existingCriteria = await db
      .select({ id: eventSurveyCriteria.id })
      .from(eventSurveyCriteria)
      .where(eq(eventSurveyCriteria.eventId, eventId));
    const existingIds = new Set(existingCriteria.map((criterion) => criterion.id));
    const submittedIds = normalized.flatMap((criterion) => criterion.id === undefined ? [] : [criterion.id]);
    if (
      new Set(submittedIds).size !== submittedIds.length ||
      submittedIds.some((id) => !existingIds.has(id))
    ) {
      throw Object.assign(new Error('A lista de serviços contém identificadores inválidos.'), { statusCode: 400 });
    }

    await db.transaction(async (tx) => {
      for (let position = 0; position < normalized.length; position++) {
        const criterion = normalized[position];
        if (criterion.id) {
          await tx
            .update(eventSurveyCriteria)
            .set({ title: criterion.title, active: criterion.active, position })
            .where(and(eq(eventSurveyCriteria.id, criterion.id), eq(eventSurveyCriteria.eventId, eventId)));
        } else {
          await tx
            .insert(eventSurveyCriteria)
            .values({ eventId, title: criterion.title, active: criterion.active, position })
            .onConflictDoNothing();
        }
      }
      await tx
        .update(events)
        .set({ satisfactionSurveyConfigured: true, updatedAt: new Date() })
        .where(eq(events.id, eventId));
    });
    return this.getOwnerSurvey(eventId);
  }

  async getPublicSurvey(token: string) {
    const candidateHashes = this.tokenCandidates(token);
    const [link] = await db
      .select({
        link: eventSurveyLinks,
        eventTitle: events.title,
      })
      .from(eventSurveyLinks)
      .innerJoin(events, eq(events.id, eventSurveyLinks.eventId))
      .where(
        and(
          sql`${eventSurveyLinks.tokenHash} IN ${candidateHashes}`,
          sql`${eventSurveyLinks.sentAt} IS NOT NULL`,
          sql`(${eventSurveyLinks.eligibilityOverride} = true OR EXISTS (
              SELECT 1 FROM event_checkins ec
              WHERE ec.invitation_id = ${eventSurveyLinks.invitationId}
                AND ec.result = 'VALIDO'
            ))`
        )
      )
      .limit(1);
    if (!link) return null;

    const criteria = await db
      .select({ id: eventSurveyCriteria.id, title: eventSurveyCriteria.title })
      .from(eventSurveyCriteria)
      .where(and(eq(eventSurveyCriteria.eventId, link.link.eventId), eq(eventSurveyCriteria.active, true)))
      .orderBy(eventSurveyCriteria.position, eventSurveyCriteria.id);

    return {
      eventTitle: link.eventTitle,
      criteria,
      submitted: Boolean(link.link.submittedAt),
    };
  }

  async submitPublicSurvey(
    token: string,
    ratings: Array<{ criterionId: number; rating: number; comment?: string }>,
    comment?: string
  ) {
    const candidateHashes = this.tokenCandidates(token);
    const [link] = await db
      .select()
      .from(eventSurveyLinks)
      .where(
        and(
          sql`${eventSurveyLinks.tokenHash} IN ${candidateHashes}`,
          sql`${eventSurveyLinks.sentAt} IS NOT NULL`,
          sql`(${eventSurveyLinks.eligibilityOverride} = true OR EXISTS (
              SELECT 1 FROM event_checkins ec
              WHERE ec.invitation_id = ${eventSurveyLinks.invitationId}
                AND ec.result = 'VALIDO'
            ))`
        )
      )
      .limit(1);
    if (!link) {
      throw Object.assign(new Error('Link da pesquisa não encontrado.'), { statusCode: 404 });
    }
    if (link.submittedAt) {
      throw Object.assign(new Error('Esta pesquisa já foi respondida.'), { statusCode: 409 });
    }

    const criteria = await db
      .select({ id: eventSurveyCriteria.id })
      .from(eventSurveyCriteria)
      .where(and(eq(eventSurveyCriteria.eventId, link.eventId), eq(eventSurveyCriteria.active, true)));
    const criterionIds = criteria.map((criterion) => criterion.id);
    const ratingIds = ratings.map((rating) => rating.criterionId);
    if (
      ratings.length !== criterionIds.length ||
      new Set(ratingIds).size !== ratingIds.length ||
      criterionIds.some((id) => !ratingIds.includes(id)) ||
      ratings.some((rating) =>
        !Number.isInteger(rating.rating) ||
        rating.rating < 1 ||
        rating.rating > 5 ||
        (rating.comment !== undefined && (typeof rating.comment !== 'string' || rating.comment.length > 1000))
      )
    ) {
      throw Object.assign(new Error('Informe uma nota de 1 a 5 estrelas para cada serviço avaliado.'), { statusCode: 400 });
    }
    if (comment !== undefined && (typeof comment !== 'string' || comment.length > 2000)) {
      throw Object.assign(new Error('O comentário deve ter no máximo 2.000 caracteres.'), { statusCode: 400 });
    }

    await db.transaction(async (tx) => {
      const [claimedLink] = await tx
        .update(eventSurveyLinks)
        .set({ submittedAt: new Date() })
        .where(and(eq(eventSurveyLinks.id, link.id), sql`${eventSurveyLinks.submittedAt} IS NULL`))
        .returning({ id: eventSurveyLinks.id });
      if (!claimedLink) {
        throw Object.assign(new Error('Esta pesquisa já foi respondida.'), { statusCode: 409 });
      }

      const [response] = await tx
        .insert(eventSurveyResponses)
        .values({ surveyLinkId: link.id, comment: comment?.trim() || null })
        .returning({ id: eventSurveyResponses.id });
      await tx.insert(eventSurveyRatings).values(
        ratings.map((rating) => ({
          responseId: response.id,
          criterionId: rating.criterionId,
          rating: rating.rating,
          comment: rating.comment?.trim() || null,
        }))
      );
    });
  }

  async processDueSurveys(now: Date = new Date()): Promise<{ links: number; sent: number; failed: number }> {
    const stats = { links: 0, sent: 0, failed: 0 };
    if (processing) return stats;
    processing = true;
    try {
      const dueDeliveries = await db
        .select({
          eventId: events.id,
          eventTitle: events.title,
          endAt: sql<Date>`coalesce(${events.endAt}, ${events.endDate}, ${events.startAt}, ${events.startDate}, ${events.eventDate})`,
          invitationId: eventInvitations.id,
          entryCode: eventInvitations.entryCode,
          guestId: eventGuests.id,
          guestName: eventGuests.name,
          email: eventGuests.email,
          phone: eventGuests.phone,
          channel: invitationDeliveries.channel,
        })
        .from(events)
        .innerJoin(eventInvitations, eq(eventInvitations.eventId, events.id))
        .innerJoin(eventGuests, eq(eventGuests.id, eventInvitations.guestId))
        .innerJoin(invitationDeliveries, eq(invitationDeliveries.invitationId, eventInvitations.id))
        .innerJoin(eventCheckins, eq(eventCheckins.invitationId, eventInvitations.id))
        .where(
          and(
            eq(invitationDeliveries.status, 'sent'),
            eq(eventCheckins.result, 'VALIDO'),
            eq(events.satisfactionSurveyConfigured, true),
            sql`coalesce(${events.endAt}, ${events.endDate}, ${events.startAt}, ${events.startDate}, ${events.eventDate}) + interval '5 days' <= ${now}`,
            sql`NOT EXISTS (
              SELECT 1
              FROM event_survey_links sl
              WHERE sl.invitation_id = ${eventInvitations.id}
                AND (
                  sl.submitted_at IS NOT NULL
                  OR EXISTS (
                    SELECT 1
                    FROM event_survey_deliveries sd
                    WHERE sd.survey_link_id = sl.id
                      AND sd.channel = ${invitationDeliveries.channel}
                      AND (sd.status = 'sent' OR (sd.status = 'failed' AND sd.attempts >= 5))
                  )
                )
            )`,
          )
        )
        .limit(BATCH_SIZE);

      const grouped = new Map<number, (typeof dueDeliveries)>();
      for (const delivery of dueDeliveries) {
        const group = grouped.get(delivery.invitationId) ?? [];
        group.push(delivery);
        grouped.set(delivery.invitationId, group);
      }

      for (const [invitationId, deliveries] of grouped) {
        const first = deliveries[0];
        const endAt = first.endAt instanceof Date ? first.endAt : new Date(first.endAt);
        if (!Number.isFinite(endAt.getTime()) || now.getTime() < endAt.getTime() + SURVEY_DELAY_MS) continue;

        try {
          const context = await planService.getEventContext(first.eventId);
          if (!this.isEligibleContext(context)) continue;
        } catch (error) {
          logger.error(`[pesquisa] Falha ao verificar elegibilidade do evento ${first.eventId}:`, error);
          continue;
        }

        await this.ensureDefaultCriteria(first.eventId);
        const entryCode = first.entryCode || (await invitationService.ensureEntryCode(invitationId));
        let [surveyLink] = await db
          .select()
          .from(eventSurveyLinks)
          .where(eq(eventSurveyLinks.invitationId, invitationId))
          .limit(1);
        if (!surveyLink) {
          [surveyLink] = await db
            .insert(eventSurveyLinks)
            .values({
              eventId: first.eventId,
              invitationId,
              guestId: first.guestId,
              tokenHash: entryCode,
              scheduledAt: new Date(endAt.getTime() + SURVEY_DELAY_MS),
            })
            .onConflictDoNothing()
            .returning();
          if (!surveyLink) {
            [surveyLink] = await db
              .select()
              .from(eventSurveyLinks)
              .where(eq(eventSurveyLinks.invitationId, invitationId))
              .limit(1);
          }
          stats.links++;
        }
        if (!surveyLink || surveyLink.submittedAt) continue;

        const uniqueChannels = Array.from(new Map(deliveries.map((delivery) => [delivery.channel, delivery])).values());
        for (const delivery of uniqueChannels) {
          const channel = delivery.channel as SurveyChannel;
          if (!['email', 'whatsapp'].includes(channel)) continue;
          const destination = channel === 'email' ? delivery.email : delivery.phone?.replace(/\D/g, '');
          if (!destination) continue;

          await db
            .insert(eventSurveyDeliveries)
            .values({ surveyLinkId: surveyLink.id, channel, destination, status: 'pending' })
            .onConflictDoNothing();
          const [deliveryRecord] = await db
            .select()
            .from(eventSurveyDeliveries)
            .where(and(eq(eventSurveyDeliveries.surveyLinkId, surveyLink.id), eq(eventSurveyDeliveries.channel, channel)))
            .limit(1);
          if (!deliveryRecord || deliveryRecord.status === 'sent') continue;

          const [claimed] = await db
            .update(eventSurveyDeliveries)
            .set({ status: 'processing', attempts: deliveryRecord.attempts + 1, errorMessage: null })
            .where(and(eq(eventSurveyDeliveries.id, deliveryRecord.id), inArray(eventSurveyDeliveries.status, ['pending', 'failed'])))
            .returning({ id: eventSurveyDeliveries.id });
          if (!claimed) continue;

          const surveyUrl = `${env.FRONTEND_URL}/avaliar/${surveyLink.tokenHash}`;
          try {
            if (channel === 'email') {
              await deliveryService.sendMail({
                to: destination,
                subject: `Como foi o evento ${first.eventTitle}?`,
                html: this.generateSurveyEmail(first.guestName, first.eventTitle, surveyUrl),
              });
            } else {
              await this.sendSurveyWhatsApp(destination, first.guestName, first.eventTitle, surveyUrl);
            }
            await db
              .update(eventSurveyDeliveries)
              .set({ status: 'sent', sentAt: new Date() })
              .where(eq(eventSurveyDeliveries.id, deliveryRecord.id));
            await db
              .update(eventSurveyLinks)
              .set({ sentAt: new Date() })
              .where(and(eq(eventSurveyLinks.id, surveyLink.id), sql`${eventSurveyLinks.sentAt} IS NULL`));
            stats.sent++;
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Falha ao enviar pesquisa.';
            await db
              .update(eventSurveyDeliveries)
              .set({ status: 'failed', errorMessage: message })
              .where(eq(eventSurveyDeliveries.id, deliveryRecord.id));
            logger.error(`[pesquisa] Falha ao enviar ${channel} para o convite ${invitationId}:`, error);
            stats.failed++;
          }
        }
      }
    } finally {
      processing = false;
    }
    return stats;
  }

  private generateSurveyEmail(guestName: string, eventTitle: string, url: string): string {
    return `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#1e293b">
      <h2>Como foi o evento ${escapeHtml(eventTitle)}?</h2>
      <p>Olá, ${escapeHtml(guestName)}! Sua opinião ajuda o responsável a avaliar os serviços do evento.</p>
      <p><a href="${escapeHtml(url)}" style="display:inline-block;padding:12px 20px;background:#4f46e5;color:#fff;text-decoration:none;border-radius:8px">Avaliar serviços</a></p>
      <p>Você poderá avaliar cada serviço de 1 a 5 estrelas.</p>
    </body></html>`;
  }

  private async sendSurveyWhatsApp(to: string, guestName: string, eventTitle: string, url: string): Promise<void> {
    if (!env.WHATSAPP_API_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID) {
      throw new Error('WhatsApp Cloud API não configurada para envio de pesquisas.');
    }
    const response = await fetch(`https://graph.facebook.com/v19.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.WHATSAPP_API_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'template',
        template: {
          name: env.WHATSAPP_SURVEY_TEMPLATE,
          language: { code: 'pt_BR' },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: guestName },
                { type: 'text', text: eventTitle },
                { type: 'text', text: url },
              ],
            },
          ],
        },
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const result = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
    if (!response.ok) {
      throw new Error(result.error?.message || `WhatsApp recusou o envio (${response.status}).`);
    }
  }
}

export const satisfactionSurveyService = new SatisfactionSurveyService();

export function startSatisfactionSurveyJob(): void {
  const timer = setInterval(() => {
    void satisfactionSurveyService
      .processDueSurveys()
      .then((stats) => {
        if (stats.sent || stats.failed) {
          logger.info(`[pesquisa] Processamento concluído: ${stats.sent} envio(s), ${stats.failed} falha(s).`);
        }
      })
      .catch((error) => logger.error('[pesquisa] Falha no processamento automático:', error));
  }, 60 * 60 * 1000);
  timer.unref();
  setTimeout(() => {
    void satisfactionSurveyService.processDueSurveys().catch((error) =>
      logger.error('[pesquisa] Falha no processamento inicial:', error)
    );
  }, 30_000).unref();
}

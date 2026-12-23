import { db } from '../config/database.js';
import {
  eventMetricArchives,
  events,
  eventGuests,
  eventInvitations,
  eventCheckins,
  eventReaders,
  invitationDeliveries,
  eventSurveyCriteria,
  eventSurveyLinks,
  eventSurveyRatings,
  eventSurveyResponses,
  EventMetricsSnapshot,
  users,
} from '../models/schema.js';
import { eq, and, sql, desc } from 'drizzle-orm';
import * as xlsx from 'xlsx';
import { escapeCsvFormula } from '../utils/csv.js';

export interface DashboardMetrics {
  totalGuests: number;
  totalInvitations: number;
  sentEmail: number;
  sentWhatsApp: number;
  pendingDeliveries: number;
  failedDeliveries: number;
  totalCheckins: number;
  absentGuests: number;
  attendanceRate: number; // percentage (0 - 100)
  recentCheckins: Array<{
    id: number;
    guestName: string;
    category: string;
    checkedInAt: Date;
    readerName: string | null;
    result: string;
  }>;
  categoryBreakdown: Array<{ category: string; total: number; present: number }>;
}

export interface OrganizationEventMetrics {
  eventId: number;
  title: string;
  category: string | null;
  eventDate: Date | null;
  archivedAt: Date | null;
  deleted: boolean;
  metrics: EventMetricsSnapshot;
}

export class ReportService {
  /**
   * Fetches real-time dashboard indicators for an event.
   */
  async getDashboardMetrics(eventId: number): Promise<DashboardMetrics> {
    // 1. Total Guests
    const [guestCountRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(eventGuests)
      .where(eq(eventGuests.eventId, eventId));
    const totalGuests = guestCountRow?.count || 0;

    // 2. Total Invitations
    const [invitationCountRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(eventInvitations)
      .where(eq(eventInvitations.eventId, eventId));
    const totalInvitations = invitationCountRow?.count || 0;

    // 3. Deliveries breakdown
    const deliveryRows = await db
      .select({
        channel: invitationDeliveries.channel,
        status: invitationDeliveries.status,
        count: sql<number>`count(*)::int`,
      })
      .from(invitationDeliveries)
      .innerJoin(eventInvitations, eq(invitationDeliveries.invitationId, eventInvitations.id))
      .where(eq(eventInvitations.eventId, eventId))
      .groupBy(invitationDeliveries.channel, invitationDeliveries.status);

    let sentEmail = 0;
    let sentWhatsApp = 0;
    let pendingDeliveries = 0;
    let failedDeliveries = 0;

    for (const r of deliveryRows) {
      if (r.status === 'sent') {
        if (r.channel === 'email') sentEmail += r.count;
        if (r.channel === 'whatsapp') sentWhatsApp += r.count;
      } else if (r.status === 'pending') {
        pendingDeliveries += r.count;
      } else if (r.status === 'failed') {
        failedDeliveries += r.count;
      }
    }

    // 4. Valid check-ins (distinct guests who entered)
    const [checkinsRow] = await db
      .select({
        totalCheckins: sql<number>`count(distinct ${eventCheckins.guestId})::int`,
      })
      .from(eventCheckins)
      .where(and(eq(eventCheckins.eventId, eventId), eq(eventCheckins.result, 'VALIDO')));

    const totalCheckins = checkinsRow?.totalCheckins || 0;
    const absentGuests = Math.max(0, totalGuests - totalCheckins);
    const attendanceRate = totalGuests > 0 ? Math.round((totalCheckins / totalGuests) * 100) : 0;

    // 5. Recent check-ins
    const recentCheckinsRows = await db
      .select({
        id: eventCheckins.id,
        guestName: eventGuests.name,
        category: eventGuests.category,
        checkedInAt: eventCheckins.checkedInAt,
        readerName: users.name,
        result: eventCheckins.result,
      })
      .from(eventCheckins)
      .innerJoin(eventGuests, eq(eventCheckins.guestId, eventGuests.id))
      .leftJoin(users, eq(eventCheckins.readerUserId, users.id))
      .where(eq(eventCheckins.eventId, eventId))
      .orderBy(desc(eventCheckins.checkedInAt))
      .limit(10);

    // 6. Category breakdown
    const categoryRows = await db
      .select({
        category: eventGuests.category,
        total: sql<number>`count(*)::int`,
      })
      .from(eventGuests)
      .where(eq(eventGuests.eventId, eventId))
      .groupBy(eventGuests.category);

    const categoryPresentRows = await db
      .select({
        category: eventGuests.category,
        present: sql<number>`count(distinct ${eventCheckins.guestId})::int`,
      })
      .from(eventCheckins)
      .innerJoin(eventGuests, eq(eventCheckins.guestId, eventGuests.id))
      .where(and(eq(eventCheckins.eventId, eventId), eq(eventCheckins.result, 'VALIDO')))
      .groupBy(eventGuests.category);

    const presentMap = new Map<string, number>();
    categoryPresentRows.forEach((r) => presentMap.set(r.category, r.present));

    const categoryBreakdown = categoryRows.map((c) => ({
      category: c.category,
      total: c.total,
      present: presentMap.get(c.category) || 0,
    }));

    return {
      totalGuests,
      totalInvitations,
      sentEmail,
      sentWhatsApp,
      pendingDeliveries,
      failedDeliveries,
      totalCheckins,
      absentGuests,
      attendanceRate,
      recentCheckins: recentCheckinsRows,
      categoryBreakdown,
    };
  }

  async getEventMetricsSnapshot(eventId: number): Promise<EventMetricsSnapshot> {
    const dashboard = await this.getDashboardMetrics(eventId);
    const [responseCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(eventSurveyResponses)
      .innerJoin(eventSurveyLinks, eq(eventSurveyLinks.id, eventSurveyResponses.surveyLinkId))
      .where(eq(eventSurveyLinks.eventId, eventId));

    const ratings = await db
      .select({
        criterionId: eventSurveyCriteria.id,
        title: eventSurveyCriteria.title,
        average: sql<number>`coalesce(avg(${eventSurveyRatings.rating}), 0)::float`,
        count: sql<number>`count(${eventSurveyRatings.id})::int`,
      })
      .from(eventSurveyCriteria)
      .leftJoin(eventSurveyRatings, eq(eventSurveyRatings.criterionId, eventSurveyCriteria.id))
      .where(eq(eventSurveyCriteria.eventId, eventId))
      .groupBy(eventSurveyCriteria.id)
      .orderBy(eventSurveyCriteria.position, eventSurveyCriteria.id);

    const generalComments = await db
      .select({
        comment: eventSurveyResponses.comment,
        submittedAt: eventSurveyResponses.submittedAt,
      })
      .from(eventSurveyResponses)
      .innerJoin(eventSurveyLinks, eq(eventSurveyLinks.id, eventSurveyResponses.surveyLinkId))
      .where(and(
        eq(eventSurveyLinks.eventId, eventId),
        sql`${eventSurveyResponses.comment} IS NOT NULL AND ${eventSurveyResponses.comment} <> ''`
      ))
      .orderBy(desc(eventSurveyResponses.submittedAt))
      .limit(50);

    const serviceComments = await db
      .select({
        service: eventSurveyCriteria.title,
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
      .orderBy(desc(eventSurveyResponses.submittedAt))
      .limit(50);

    const comments = [
      ...generalComments.map((row) => ({
        service: null,
        comment: row.comment ?? '',
        submittedAt: row.submittedAt.toISOString(),
      })),
      ...serviceComments.map((row) => ({
        service: row.service,
        comment: row.comment ?? '',
        submittedAt: row.submittedAt.toISOString(),
      })),
    ].sort((a, b) => b.submittedAt.localeCompare(a.submittedAt)).slice(0, 50);

    return {
      totalGuests: dashboard.totalGuests,
      totalInvitations: dashboard.totalInvitations,
      sentEmail: dashboard.sentEmail,
      sentWhatsApp: dashboard.sentWhatsApp,
      pendingDeliveries: dashboard.pendingDeliveries,
      failedDeliveries: dashboard.failedDeliveries,
      totalCheckins: dashboard.totalCheckins,
      absentGuests: dashboard.absentGuests,
      attendanceRate: dashboard.attendanceRate,
      categoryBreakdown: dashboard.categoryBreakdown,
      satisfaction: {
        totalResponses: Number(responseCount?.count ?? 0),
        ratings: ratings.map((rating) => ({
          criterionId: rating.criterionId,
          title: rating.title,
          average: Number(rating.average),
          count: Number(rating.count),
        })),
        comments,
      },
    };
  }

  async getOrganizationMetrics(organizationId: number) {
    const activeEvents = await db
      .select({
        id: events.id,
        title: events.title,
        category: events.category,
        eventDate: sql<Date | null>`coalesce(${events.endAt}, ${events.endDate}, ${events.startAt}, ${events.startDate}, ${events.eventDate})`,
      })
      .from(events)
      .where(eq(events.organizationId, organizationId));

    const archives = await db
      .select()
      .from(eventMetricArchives)
      .where(eq(eventMetricArchives.organizationId, organizationId));

    const liveMetrics: OrganizationEventMetrics[] = await Promise.all(
      activeEvents.map(async (event) => ({
        eventId: event.id,
        title: event.title,
        category: event.category,
        eventDate: event.eventDate,
        archivedAt: null,
        deleted: false,
        metrics: await this.getEventMetricsSnapshot(event.id),
      }))
    );
    const archivedMetrics: OrganizationEventMetrics[] = archives.map((archive) => ({
      eventId: archive.sourceEventId,
      title: archive.eventTitle,
      category: archive.category,
      eventDate: archive.eventDate,
      archivedAt: archive.archivedAt,
      deleted: true,
      metrics: archive.metrics,
    }));

    const eventMetrics = [...liveMetrics, ...archivedMetrics].sort((a, b) => {
      const aDate = a.eventDate?.getTime() ?? a.archivedAt?.getTime() ?? 0;
      const bDate = b.eventDate?.getTime() ?? b.archivedAt?.getTime() ?? 0;
      return bDate - aDate;
    });
    let ratingTotal = 0;
    let ratingCount = 0;
    const totals = eventMetrics.reduce(
      (sum, event) => {
        const metrics = event.metrics;
        sum.totalGuests += metrics.totalGuests;
        sum.totalInvitations += metrics.totalInvitations;
        sum.totalCheckins += metrics.totalCheckins;
        sum.absentGuests += metrics.absentGuests;
        sum.sentEmail += metrics.sentEmail;
        sum.sentWhatsApp += metrics.sentWhatsApp;
        sum.surveyResponses += metrics.satisfaction.totalResponses;
        for (const rating of metrics.satisfaction.ratings) {
          ratingTotal += rating.average * rating.count;
          ratingCount += rating.count;
        }
        return sum;
      },
      {
        eventCount: eventMetrics.length,
        totalGuests: 0,
        totalInvitations: 0,
        totalCheckins: 0,
        absentGuests: 0,
        sentEmail: 0,
        sentWhatsApp: 0,
        surveyResponses: 0,
        attendanceRate: 0,
        satisfactionAverage: 0,
      }
    );
    totals.attendanceRate = totals.totalGuests
      ? Math.round((totals.totalCheckins / totals.totalGuests) * 100)
      : 0;
    totals.satisfactionAverage = ratingCount ? Number((ratingTotal / ratingCount).toFixed(2)) : 0;

    return { totals, events: eventMetrics };
  }

  /**
   * Generates CSV / Excel export for guests, check-ins, or absences.
   */
  async exportReport(eventId: number, type: 'guests' | 'checkins' | 'absent' | 'deliveries', format: 'xlsx' | 'csv' = 'xlsx'): Promise<Buffer> {
    let data: any[] = [];

    if (type === 'guests') {
      const rows = await db
        .select({
          ID: eventGuests.id,
          Nome: eventGuests.name,
          Email: eventGuests.email,
          Telefone: eventGuests.phone,
          Categoria: eventGuests.category,
          Observações: eventGuests.notes,
          DataCadastro: eventGuests.createdAt,
        })
        .from(eventGuests)
        .where(eq(eventGuests.eventId, eventId))
        .orderBy(eventGuests.name);

      data = rows;
    } else if (type === 'checkins') {
      const rows = await db
        .select({
          ID: eventCheckins.id,
          Convidado: eventGuests.name,
          Categoria: eventGuests.category,
          HorárioEntrada: eventCheckins.checkedInAt,
          Resultado: eventCheckins.result,
          Leitor: users.name,
          Dispositivo: eventCheckins.deviceIdentifier,
        })
        .from(eventCheckins)
        .innerJoin(eventGuests, eq(eventCheckins.guestId, eventGuests.id))
        .leftJoin(users, eq(eventCheckins.readerUserId, users.id))
        .where(eq(eventCheckins.eventId, eventId))
        .orderBy(desc(eventCheckins.checkedInAt));

      data = rows;
    } else if (type === 'absent') {
      const rows = await db
        .select({
          ID: eventGuests.id,
          Nome: eventGuests.name,
          Email: eventGuests.email,
          Telefone: eventGuests.phone,
          Categoria: eventGuests.category,
        })
        .from(eventGuests)
        .where(
          and(
            eq(eventGuests.eventId, eventId),
            sql`${eventGuests.id} NOT IN (SELECT guest_id FROM event_checkins WHERE event_id = ${eventId} AND result = 'VALIDO')`
          )
        )
        .orderBy(eventGuests.name);

      data = rows;
    } else if (type === 'deliveries') {
      const rows = await db
        .select({
          ID: invitationDeliveries.id,
          Canal: invitationDeliveries.channel,
          Destino: invitationDeliveries.destination,
          Status: invitationDeliveries.status,
          Tentativas: invitationDeliveries.attempts,
          Erro: invitationDeliveries.errorMessage,
          DataEnvio: invitationDeliveries.sentAt,
        })
        .from(invitationDeliveries)
        .innerJoin(eventInvitations, eq(invitationDeliveries.invitationId, eventInvitations.id))
        .where(eq(eventInvitations.eventId, eventId))
        .orderBy(desc(invitationDeliveries.createdAt));

      data = rows;
    }

    // XLSX cells are typed as text and never run as formulas, so only the CSV needs escaping
    const rows =
      format === 'csv'
        ? data.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, escapeCsvFormula(value)])))
        : data;
    const worksheet = xlsx.utils.json_to_sheet(rows);
    const workbook = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(workbook, worksheet, 'Relatório');

    if (format === 'csv') {
      // Excel only reads UTF-8 CSV correctly (accents in names) when the file starts with a BOM.
      // ";" is the list separator Excel uses in pt-BR.
      const csvStr = xlsx.utils.sheet_to_csv(worksheet, { FS: ';' });
      return Buffer.from('\uFEFF' + csvStr, 'utf-8');
    }

    return xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  }
}

export const reportService = new ReportService();
export default reportService;


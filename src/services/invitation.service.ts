import crypto from 'node:crypto';
import { db } from '../config/database.js';
import {
  eventInvitations,
  events,
  eventGuests,
  organizationMarketingContacts,
  EventInvitation,
  EventGuest,
  Event,
} from '../models/schema.js';
import { eq, and, ne, inArray, sql } from 'drizzle-orm';
import { generateQRCode } from '../utils/qrcode.js';
import { env } from '../config/env.js';
import { logAuditEvent } from './audit.service.js';
import { isEventOver } from '../utils/eventWindow.js';
import PDFDocument from 'pdfkit';
import { isUniqueViolation } from '../utils/dbErrors.js';
import { planService } from './plan.service.js';
import { buildGoogleMapsSearchUrl } from '../utils/maps.js';
import { storedCandidates } from '../utils/encryption.js';

export interface IssuedInvitation {
  id: number;
  eventId: number;
  guestId: number;
  guestName: string;
  guestCategory: string;
  tokenHash: string;
  entryCode: string;
  rawToken?: string;
  qrCodeUrl: string;
  inviteUrl: string;
  status: string;
  maxEntries: number;
  usedEntries: number;
  validFrom: Date | null;
  validUntil: Date | null;
  issuedAt: Date | null;
  revokedAt: Date | null;
}

/** Date from a Date or date string (request bodies send strings); null when missing/invalid. */
const toDate = (value: unknown): Date | null => {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return isNaN(d.getTime()) ? null : d;
};

export class InvitationService {
  private readonly entryCodeAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  /**
   * Generates a cryptographically secure random token (64 hex chars).
   */
  generateSecureToken(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  /**
   * Hashes a token with SHA-256 for secure database storage.
   */
  hashToken(token: string): string {
    return crypto.createHash('sha256').update(token.trim()).digest('hex');
  }

  generateEntryCode(): string {
    return Array.from(crypto.randomBytes(8), (byte) => this.entryCodeAlphabet[byte & 31]).join('');
  }

  async ensureEntryCode(invitationId: number): Promise<string> {
    const [existing] = await db
      .select({ entryCode: eventInvitations.entryCode })
      .from(eventInvitations)
      .where(eq(eventInvitations.id, invitationId))
      .limit(1);
    if (!existing) throw new Error('Convite não encontrado.');
    if (existing.entryCode) return existing.entryCode;

    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        const [updated] = await db
          .update(eventInvitations)
          .set({ entryCode: this.generateEntryCode(), updatedAt: new Date() })
          .where(and(eq(eventInvitations.id, invitationId), sql`${eventInvitations.entryCode} IS NULL`))
          .returning({ entryCode: eventInvitations.entryCode });
        if (updated?.entryCode) return updated.entryCode;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }

      const [current] = await db
        .select({ entryCode: eventInvitations.entryCode })
        .from(eventInvitations)
        .where(eq(eventInvitations.id, invitationId))
        .limit(1);
      if (current?.entryCode) return current.entryCode;
    }

    throw new Error('Não foi possível gerar um código exclusivo para o convite.');
  }

  /**
   * Values `token_hash` may hold for a token taken from an invitation link.
   * Links carry either the raw token (right after creation) or the stored hash (lists, e-mails,
   * PDFs). Both are 64 hex chars, so the length alone cannot tell them apart: try both.
   */
  tokenHashCandidates(tokenOrHash: string): string[] {
    const clean = String(tokenOrHash ?? '').trim();
    if (!clean) return [];
    return [clean.toLowerCase(), this.hashToken(clean)].flatMap((hash) =>
      storedCandidates(hash, 'event_invitations.token_hash')
    );
  }

  /**
   * Resolves the invitation id for a public link token (raw token or hash).
   */
  async findInvitationIdByToken(tokenOrHash: string): Promise<number | null> {
    const candidates = this.tokenHashCandidates(tokenOrHash);
    if (candidates.length === 0) return null;
    const [row] = await db
      .select({ id: eventInvitations.id })
      .from(eventInvitations)
      .where(sql`${eventInvitations.tokenHash} IN ${candidates}`)
      .limit(1);
    return row ? row.id : null;
  }

  /**
   * Generates or retrieves an individual invitation for a guest.
   */
  async createInvitation(
    eventId: number,
    guestId: number,
    userId: number,
    options?: { maxEntries?: number; validFrom?: Date; validUntil?: Date },
    ipAddress?: string
  ): Promise<IssuedInvitation> {
    const [guest] = await db
      .select()
      .from(eventGuests)
      .where(and(eq(eventGuests.id, guestId), eq(eventGuests.eventId, eventId)))
      .limit(1);

    if (!guest) {
      throw new Error('Convidado não encontrado para este evento.');
    }

    const [event] = await db
      .select()
      .from(events)
      .where(eq(events.id, eventId))
      .limit(1);

    if (!event) {
      throw new Error('Evento não encontrado.');
    }

    // Check if an active invitation already exists (cancelled ones from earlier reissues are ignored,
    // otherwise a guest with a cancelled invitation would get a new active one on every call)
    const [existing] = await db
      .select()
      .from(eventInvitations)
      .where(
        and(
          eq(eventInvitations.guestId, guestId),
          eq(eventInvitations.eventId, eventId),
          ne(eventInvitations.status, 'cancelled')
        )
      )
      .limit(1);

    if (existing) {
      const inviteUrl = `${env.FRONTEND_URL}/convite/${existing.tokenHash}`;
      const entryCode = await this.ensureEntryCode(existing.id);
      const qrCodeUrl = await generateQRCode(entryCode);

      return {
        id: existing.id,
        eventId: existing.eventId,
        guestId: existing.guestId,
        guestName: guest.name,
        guestCategory: guest.category,
        tokenHash: existing.tokenHash,
        entryCode,
        qrCodeUrl,
        inviteUrl,
        status: existing.status,
        maxEntries: existing.maxEntries,
        usedEntries: existing.usedEntries,
        validFrom: existing.validFrom,
        validUntil: existing.validUntil,
        issuedAt: existing.issuedAt,
        revokedAt: existing.revokedAt,
      };
    }

    const requestedMax = Number(options?.maxEntries);
    const maxEntries =
      Number.isInteger(requestedMax) && requestedMax > 0 ? requestedMax : event.maxEntriesPerInvitation || 1;
    const now = new Date();

    let rawToken = '';
    let tokenHash = '';
    let newInvite: EventInvitation | undefined;
    for (let attempt = 0; attempt < 10 && !newInvite; attempt++) {
      rawToken = this.generateSecureToken();
      tokenHash = this.hashToken(rawToken);
      try {
        [newInvite] = await db
          .insert(eventInvitations)
          .values({
            eventId,
            guestId,
            tokenHash,
            entryCode: this.generateEntryCode(),
            status: 'pending',
            maxEntries,
            usedEntries: 0,
            // Only an explicit validity is stored. By default the invitation follows the event's current
            // dates at check-in (copying the end time here made invitations of an event whose dates were
            // later changed — or already over — come out expired)
            validFrom: toDate(options?.validFrom),
            validUntil: toDate(options?.validUntil),
            issuedAt: now,
          })
          .onConflictDoNothing({ target: eventInvitations.entryCode })
          .returning();
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    }
    if (!newInvite) throw new Error('Não foi possível gerar um código exclusivo para o convite.');
    const entryCode = newInvite.entryCode;
    if (!entryCode) throw new Error('O código do convite não foi persistido corretamente.');

    // The public verification link uses the raw token so only holders of the link can access it
    const inviteUrl = `${env.FRONTEND_URL}/convite/${rawToken}`;
    const qrCodeUrl = await generateQRCode(entryCode);

    await logAuditEvent(
      eventId,
      userId,
      'INVITATION_CREATE',
      'event_invitations',
      newInvite.id,
      { guestId, guestName: guest.name },
      ipAddress
    );

    return {
      id: newInvite.id,
      eventId: newInvite.eventId,
      guestId: newInvite.guestId,
      guestName: guest.name,
      guestCategory: guest.category,
      tokenHash: newInvite.tokenHash,
      entryCode,
      rawToken,
      qrCodeUrl,
      inviteUrl,
      status: newInvite.status,
      maxEntries: newInvite.maxEntries,
      usedEntries: newInvite.usedEntries,
      validFrom: newInvite.validFrom,
      validUntil: newInvite.validUntil,
      issuedAt: newInvite.issuedAt,
      revokedAt: newInvite.revokedAt,
    };
  }

  /**
   * Warning shown when invitations are generated for an event that is already over
   * (they would be refused at the gate until the event dates are fixed). Null when all is fine.
   */
  async getEventEndedWarning(eventId: number): Promise<string | null> {
    const [event] = await db
      .select({ endAt: events.endAt, endDate: events.endDate })
      .from(events)
      .where(eq(events.id, eventId))
      .limit(1);
    if (!event || !isEventOver(event)) return null;
    return 'Atenção: o horário de término deste evento já passou, então a portaria vai recusar estes convites como expirados. Ajuste a data de término do evento.';
  }

  /**
   * Generates invitations for all guests who do not have an active invitation yet.
   */
  async generateBulkInvitations(
    eventId: number,
    userId: number,
    ipAddress?: string
  ): Promise<{ generated: number; totalGuests: number }> {
    const allGuests = await db
      .select({ id: eventGuests.id })
      .from(eventGuests)
      .where(eq(eventGuests.eventId, eventId));

    let generated = 0;

    for (const g of allGuests) {
      const [existing] = await db
        .select({ id: eventInvitations.id })
        .from(eventInvitations)
        .where(and(eq(eventInvitations.guestId, g.id), eq(eventInvitations.eventId, eventId)))
        .limit(1);

      if (!existing) {
        await this.createInvitation(eventId, g.id, userId, undefined, ipAddress);
        generated++;
      }
    }

    return {
      generated,
      totalGuests: allGuests.length,
    };
  }

  /**
   * Cancels / Revokes an invitation immediately.
   */
  async revokeInvitation(invitationId: number, userId: number, ipAddress?: string): Promise<EventInvitation> {
    const [invitation] = await db
      .select()
      .from(eventInvitations)
      .where(eq(eventInvitations.id, invitationId))
      .limit(1);

    if (!invitation) {
      throw new Error('Convite não encontrado.');
    }

    const [updated] = await db
      .update(eventInvitations)
      .set({
        status: 'cancelled',
        revokedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(eventInvitations.id, invitationId))
      .returning();

    await logAuditEvent(
      invitation.eventId,
      userId,
      'INVITATION_REVOKE',
      'event_invitations',
      invitationId,
      undefined,
      ipAddress
    );

    return updated;
  }

  /**
   * Cancels previous invitation and reissues a brand new one with a fresh token.
   */
  async reissueInvitation(
    invitationId: number,
    userId: number,
    ipAddress?: string
  ): Promise<IssuedInvitation> {
    const [oldInvite] = await db
      .select()
      .from(eventInvitations)
      .where(eq(eventInvitations.id, invitationId))
      .limit(1);

    if (!oldInvite) {
      throw new Error('Convite original não encontrado.');
    }

    // Revoke old invitation
    await this.revokeInvitation(invitationId, userId, ipAddress);

    // Create new invitation for the same guest. The old validity is not carried over: older
    // invitations stored a copy of the event end, which would make the new one expired as well
    const newInvite = await this.createInvitation(
      oldInvite.eventId,
      oldInvite.guestId,
      userId,
      { maxEntries: oldInvite.maxEntries },
      ipAddress
    );

    await logAuditEvent(
      oldInvite.eventId,
      userId,
      'INVITATION_REISSUE',
      'event_invitations',
      newInvite.id,
      { oldInvitationId: invitationId },
      ipAddress
    );

    return newInvite;
  }

  /**
   * Fetches public invitation details by token or hash.
   */
  async getPublicInvitation(tokenOrHash: string) {
    const candidates = this.tokenHashCandidates(tokenOrHash);
    if (candidates.length === 0) return null;

    const rows = await db
      .select({
        invitation: eventInvitations,
        guest: eventGuests,
        event: events,
      })
      .from(eventInvitations)
      .innerJoin(eventGuests, eq(eventInvitations.guestId, eventGuests.id))
      .innerJoin(events, eq(eventInvitations.eventId, events.id))
      .where(sql`${eventInvitations.tokenHash} IN ${candidates}`)
      .limit(1);

    if (rows.length === 0) return null;

    const { invitation, guest, event } = rows[0];
    const entryCode = await this.ensureEntryCode(invitation.id);
    const organizationId = event.organizationId ?? await planService.resolveEventOrganizationId(event.id);
    const [marketingContact] = guest.email && organizationId
      ? await db
          .select({ marketingConsent: organizationMarketingContacts.marketingConsent })
          .from(organizationMarketingContacts)
          .where(and(
            eq(organizationMarketingContacts.organizationId, organizationId),
            eq(organizationMarketingContacts.emailNormalized, guest.email.trim().toLowerCase())
          ))
          .limit(1)
      : [];

    const qrCodeUrl = await generateQRCode(entryCode);

    return {
      invitation: {
        id: invitation.id,
        entryCode,
        status: invitation.status,
        maxEntries: invitation.maxEntries,
        usedEntries: invitation.usedEntries,
        validFrom: invitation.validFrom,
        validUntil: invitation.validUntil,
        issuedAt: invitation.issuedAt,
        qrCodeUrl,
      },
      guest: {
        id: guest.id,
        name: guest.name,
        category: guest.category,
      },
      marketingConsent: Boolean(marketingContact?.marketingConsent),
      canOptIntoMarketing: Boolean(guest.email),
      event: {
        id: event.id,
        uuid: event.uuid,
        title: event.title,
        description: event.description,
        category: event.category,
        startAt: event.startAt || event.startDate || event.eventDate,
        endAt: event.endAt || event.endDate,
        location: event.location,
        locationMapsUrl: event.locationMapsUrl ?? null,
        coverImage: event.coverImage,
        backgroundImage: event.backgroundImage,
        invitationTemplate: event.invitationTemplate,
      },
    };
  }

  /**
   * Generates a PDF buffer of an invitation for printing or download.
   */
  async generatePDF(invitationId: number): Promise<Buffer> {
    const rows = await db
      .select({
        invitation: eventInvitations,
        guest: eventGuests,
        event: events,
      })
      .from(eventInvitations)
      .innerJoin(eventGuests, eq(eventInvitations.guestId, eventGuests.id))
      .innerJoin(events, eq(eventInvitations.eventId, events.id))
      .where(eq(eventInvitations.id, invitationId))
      .limit(1);

    if (rows.length === 0) {
      throw new Error('Convite não encontrado.');
    }

    const { invitation, guest, event } = rows[0];
    const entryCode = await this.ensureEntryCode(invitation.id);

    const qrDataUrl = await generateQRCode(entryCode);
    const qrBase64 = qrDataUrl.replace(/^data:image\/png;base64,/, '');
    const qrBuffer = Buffer.from(qrBase64, 'base64');

    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A5', margin: 40 });
      const buffers: Buffer[] = [];

      doc.on('data', (chunk) => buffers.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(buffers)));
      doc.on('error', (err) => reject(err));

      // Header Banner / Title
      doc.rect(0, 0, doc.page.width, 90).fill('#1E293B');
      doc.fillColor('#FFFFFF').fontSize(22).font('Helvetica-Bold')
         .text(event.title || 'FotoQREventos Convite', 40, 32, { align: 'center', width: doc.page.width - 80 });

      doc.moveDown(4);

      // Guest Name & Category
      doc.fillColor('#0F172A').fontSize(18).font('Helvetica-Bold')
         .text(guest.name, { align: 'center' });
      doc.fillColor('#6366F1').fontSize(12).font('Helvetica')
         .text(`Categoria: ${guest.category}`, { align: 'center' });

      doc.moveDown(1.5);

      // Event Details Box
      const eventDate = event.startAt || event.startDate || event.eventDate;
      if (eventDate) {
        doc.fillColor('#475569').fontSize(11).font('Helvetica')
           .text(`Data: ${new Date(eventDate).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`, { align: 'center' });
      }

      if (event.location) {
        const mapsLink = event.locationMapsUrl || buildGoogleMapsSearchUrl(event.location);
        doc.fillColor('#4F46E5').fontSize(11).font('Helvetica')
           .text(`Local (ver no mapa): ${event.location}`, {
             align: 'center',
             link: mapsLink,
             underline: true,
           });
      }

      doc.moveDown(1.5);

      // Embed QR Code
      const qrSize = 160;
      const qrX = (doc.page.width - qrSize) / 2;
      doc.image(qrBuffer, qrX, doc.y, { width: qrSize, height: qrSize });
      doc.y += qrSize + 8;

      // Short code under the QR is also used for manual entry at the gate.
      doc.fillColor('#94A3B8').fontSize(7).font('Helvetica').text('CÓDIGO DO CONVITE', { align: 'center' });
      doc.fillColor('#334155').fontSize(16).font('Courier-Bold').text(entryCode, { align: 'center' });
      doc.moveDown(0.8);

      // Instructions
      doc.fillColor('#64748B').fontSize(10).font('Helvetica')
         .text('Apresente este QR Code na portaria do evento para liberação de acesso.', { align: 'center' });
      doc.text(`Entradas permitidas: ${invitation.maxEntries}`, { align: 'center' });

      doc.end();
    });
  }
}

export const invitationService = new InvitationService();
export default invitationService;


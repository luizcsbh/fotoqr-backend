import crypto from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../config/database.js';
import {
  eventGuests,
  eventInvitations,
  events,
  marketingCampaignDeliveries,
  marketingCampaigns,
  organizationMarketingContacts,
} from '../models/schema.js';
import { env } from '../config/env.js';
import { escapeHtml } from '../utils/html.js';
import { logger } from '../utils/logger.js';
import { deliveryService } from './delivery.service.js';
import { planService } from './plan.service.js';

const EMAIL_BATCH_SIZE = 5;

export class MarketingService {
  private normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  async setConsentForInvitation(invitationId: number, optedIn: boolean) {
    const [row] = await db
      .select({
        eventId: events.id,
        eventTitle: events.title,
        organizationId: events.organizationId,
        guestName: eventGuests.name,
        guestEmail: eventGuests.email,
      })
      .from(eventInvitations)
      .innerJoin(events, eq(events.id, eventInvitations.eventId))
      .innerJoin(eventGuests, eq(eventGuests.id, eventInvitations.guestId))
      .where(eq(eventInvitations.id, invitationId))
      .limit(1);

    if (!row) {
      throw Object.assign(new Error('Convite não encontrado.'), { statusCode: 404 });
    }
    if (!row.guestEmail?.trim()) {
      throw Object.assign(new Error('Este convite não possui e-mail para receber campanhas.'), { statusCode: 400 });
    }

    const organizationId = row.organizationId ?? await planService.resolveEventOrganizationId(row.eventId);
    if (!organizationId) {
      throw new Error('Não foi possível identificar a organização deste convite.');
    }
    const emailNormalized = this.normalizeEmail(row.guestEmail);
    const now = new Date();
    await db
      .insert(organizationMarketingContacts)
      .values({
        organizationId,
        name: row.guestName,
        email: row.guestEmail.trim(),
        emailNormalized,
        marketingConsent: optedIn,
        consentUpdatedAt: now,
        sourceEventId: row.eventId,
        sourceEventTitle: row.eventTitle,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [organizationMarketingContacts.organizationId, organizationMarketingContacts.emailNormalized],
        set: {
          name: row.guestName,
          email: row.guestEmail.trim(),
          marketingConsent: optedIn,
          consentUpdatedAt: now,
          sourceEventId: row.eventId,
          sourceEventTitle: row.eventTitle,
          updatedAt: now,
        },
      });

    return { marketingConsent: optedIn };
  }

  async getOrganizationMailingDashboard(organizationId: number) {
    const contacts = await db
      .select({
        id: organizationMarketingContacts.id,
        name: organizationMarketingContacts.name,
        email: organizationMarketingContacts.email,
        marketingConsent: organizationMarketingContacts.marketingConsent,
        sourceEventTitle: organizationMarketingContacts.sourceEventTitle,
        consentUpdatedAt: organizationMarketingContacts.consentUpdatedAt,
      })
      .from(organizationMarketingContacts)
      .where(eq(organizationMarketingContacts.organizationId, organizationId))
      .orderBy(organizationMarketingContacts.name);
    const campaigns = await db
      .select({
        id: marketingCampaigns.id,
        subject: marketingCampaigns.subject,
        status: marketingCampaigns.status,
        recipientCount: marketingCampaigns.recipientCount,
        sentCount: marketingCampaigns.sentCount,
        failedCount: marketingCampaigns.failedCount,
        skippedCount: marketingCampaigns.skippedCount,
        createdAt: marketingCampaigns.createdAt,
        completedAt: marketingCampaigns.completedAt,
      })
      .from(marketingCampaigns)
      .where(eq(marketingCampaigns.organizationId, organizationId))
      .orderBy(desc(marketingCampaigns.createdAt))
      .limit(50);

    return {
      contacts,
      optedInCount: contacts.filter((contact) => contact.marketingConsent).length,
      campaigns,
      emailConfigured: deliveryService.isEmailConfigured(),
    };
  }

  async sendCampaign(
    organizationId: number,
    createdByUserId: number,
    subject: string,
    body: string
  ) {
    if (!deliveryService.isEmailConfigured()) {
      throw Object.assign(new Error('O envio de e-mail não está configurado.'), { statusCode: 503 });
    }

    const recipients = await db
      .select({
        id: organizationMarketingContacts.id,
        name: organizationMarketingContacts.name,
        email: organizationMarketingContacts.email,
        emailNormalized: organizationMarketingContacts.emailNormalized,
      })
      .from(organizationMarketingContacts)
      .where(and(
        eq(organizationMarketingContacts.organizationId, organizationId),
        eq(organizationMarketingContacts.marketingConsent, true)
      ))
      .orderBy(organizationMarketingContacts.emailNormalized);

    if (recipients.length === 0) {
      throw Object.assign(new Error('Não há contatos com consentimento de marketing para receber esta campanha.'), { statusCode: 400 });
    }

    const campaign = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(marketingCampaigns)
        .values({
          organizationId,
          createdByUserId,
          subject: subject.trim(),
          body: body.trim(),
          status: 'sending',
          recipientCount: recipients.length,
        })
        .returning();
      await tx.insert(marketingCampaignDeliveries).values(
        recipients.map((recipient) => ({
          campaignId: created.id,
          emailNormalized: recipient.emailNormalized,
          email: recipient.email,
          status: 'pending',
        }))
      );
      return created;
    });

    const escapedBody = escapeHtml(body.trim()).replace(/\r\n|\r|\n/g, '<br />');
    let sentCount = 0;
    let failedCount = 0;
    let skippedCount = 0;

    for (let offset = 0; offset < recipients.length; offset += EMAIL_BATCH_SIZE) {
      const batch = recipients.slice(offset, offset + EMAIL_BATCH_SIZE);
      await Promise.all(batch.map(async (recipient) => {
        const [delivery] = await db
          .select({ id: marketingCampaignDeliveries.id })
          .from(marketingCampaignDeliveries)
          .where(and(
            eq(marketingCampaignDeliveries.campaignId, campaign.id),
            eq(marketingCampaignDeliveries.emailNormalized, recipient.emailNormalized)
          ))
          .limit(1);
        if (!delivery) throw new Error(`Registro de envio da campanha ${campaign.id} não encontrado.`);

        const [currentContact] = await db
          .select({ marketingConsent: organizationMarketingContacts.marketingConsent })
          .from(organizationMarketingContacts)
          .where(eq(organizationMarketingContacts.id, recipient.id))
          .limit(1);
        if (!currentContact?.marketingConsent) {
          await db
            .update(marketingCampaignDeliveries)
            .set({ status: 'cancelled', errorMessage: 'Consentimento retirado antes do envio.' })
            .where(eq(marketingCampaignDeliveries.id, delivery.id));
          skippedCount++;
          return;
        }

        const unsubscribeToken = this.createUnsubscribeToken(recipient.id, recipient.emailNormalized);
        const unsubscribeUrl =
          `${env.FRONTEND_URL.replace(/\/$/, '')}/descadastrar?contato=${recipient.id}&token=${encodeURIComponent(unsubscribeToken)}`;
        try {
          await deliveryService.sendMail({
            to: recipient.email,
            subject: subject.trim(),
            html: `
              <main style="font-family:Arial,sans-serif;max-width:640px;margin:auto;color:#1e293b">
                <h1 style="font-size:22px">${escapeHtml(subject.trim())}</h1>
                <p style="font-size:15px;line-height:1.6">${escapedBody}</p>
                <hr style="border:0;border-top:1px solid #e2e8f0;margin:28px 0">
                <p style="font-size:12px;color:#64748b">
                  Você recebe esta mensagem porque autorizou o recebimento de campanhas.
                  <a href="${escapeHtml(unsubscribeUrl)}">Cancelar inscrição</a>
                </p>
              </main>
            `,
          });
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : 'Falha inesperada no envio.';
          await db
            .update(marketingCampaignDeliveries)
            .set({ status: 'failed', errorMessage: errorMessage.slice(0, 1000) })
            .where(eq(marketingCampaignDeliveries.id, delivery.id));
          failedCount++;
          logger.error(`[marketing] Falha ao enviar campanha ${campaign.id} para contato ${recipient.id}:`, error);
          return;
        }

        await db
          .update(marketingCampaignDeliveries)
          .set({ status: 'sent', sentAt: new Date() })
          .where(eq(marketingCampaignDeliveries.id, delivery.id));
        sentCount++;
      }));
    }

    const status = failedCount === 0 && skippedCount === 0
      ? 'sent'
      : sentCount === 0 && failedCount === 0
        ? 'cancelled'
        : sentCount === 0
          ? 'failed'
          : 'partial';
    await db
      .update(marketingCampaigns)
      .set({ status, sentCount, failedCount, skippedCount, completedAt: new Date() })
      .where(eq(marketingCampaigns.id, campaign.id));

    return {
      id: campaign.id,
      status,
      recipientCount: recipients.length,
      sentCount,
      failedCount,
      skippedCount,
    };
  }

  async unsubscribe(contactId: number, token: string): Promise<void> {
    const [contact] = await db
      .select({
        id: organizationMarketingContacts.id,
        emailNormalized: organizationMarketingContacts.emailNormalized,
      })
      .from(organizationMarketingContacts)
      .where(eq(organizationMarketingContacts.id, contactId))
      .limit(1);
    if (!contact || !this.isValidUnsubscribeToken(contact.id, contact.emailNormalized, token)) {
      throw Object.assign(new Error('Link de cancelamento inválido ou expirado.'), { statusCode: 404 });
    }
    await db
      .update(organizationMarketingContacts)
      .set({ marketingConsent: false, consentUpdatedAt: new Date(), updatedAt: new Date() })
      .where(eq(organizationMarketingContacts.id, contact.id));
  }

  private createUnsubscribeToken(contactId: number, emailNormalized: string): string {
    return crypto
      .createHmac('sha256', env.JWT_SECRET)
      .update(`${contactId}:${emailNormalized}`)
      .digest('hex');
  }

  private isValidUnsubscribeToken(contactId: number, emailNormalized: string, token: string): boolean {
    if (!/^[a-f0-9]{64}$/i.test(token)) return false;
    const expected = Buffer.from(this.createUnsubscribeToken(contactId, emailNormalized), 'hex');
    const supplied = Buffer.from(token, 'hex');
    return expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
  }
}

export const marketingService = new MarketingService();

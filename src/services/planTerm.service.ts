import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { db } from '../config/database.js';
import { env } from '../config/env.js';
import { auditLogs, notifications, organizations, plans, subscriptions, users } from '../models/schema.js';
import { escapeHtml } from '../utils/html.js';
import { logger } from '../utils/logger.js';
import { RENEWAL_WINDOW_MS } from '../utils/planTerm.js';
import { recordAudit } from './audit.service.js';
import { deliveryService } from './delivery.service.js';
import { paymentGateway } from './paymentGateway.service.js';

const DAY = 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
let running = false;

type Stage = '7_days' | '1_day' | 'over';

const formatDate = (date: Date) => date.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

function describe(stage: Stage, isTrial: boolean, planName: string, end: Date, isCanceled: boolean): { level: string; title: string; message: string } {
  const what = isTrial ? `O teste do plano ${planName}` : `O plano ${planName}`;
  const next = isCanceled
    ? 'Você pode contratar de novo quando quiser.'
    : paymentGateway.get()
    ? isTrial ? 'Contrate o plano para continuar com os recursos dele.' : 'Renove para continuar com os recursos dele.'
    : 'Para continuar com ele, fale com a equipe FotoQR.';
  if (stage === 'over') {
    return {
      level: 'critical',
      title: `${what} terminou`,
      message: `${what} terminou em ${formatDate(end)}. Sua conta agora segue os limites do plano Pessoal Grátis; suas fotos e eventos não foram apagados. ${next}`,
    };
  }
  return {
    level: stage === '1_day' ? 'critical' : 'warning',
    title: `${what} termina em ${formatDate(end)}`,
    message: `${what} vale até ${formatDate(end)}. Depois disso, a conta passa a seguir os limites do plano Pessoal Grátis. ${next}`,
  };
}

/** Tells the account owners that their trial or paid term is ending, or is over: once for each stage. */
export async function processPlanTerms(now: Date = new Date()): Promise<{ notices: number }> {
  const stats = { notices: 0 };
  if (running) return stats;
  running = true;
  try {
    const rows = await db
      .select({
        organizationId: subscriptions.organizationId,
        status: subscriptions.status,
        end: subscriptions.currentPeriodEnd,
        canceledAt: subscriptions.canceledAt,
        planSlug: plans.slug,
        planName: plans.name,
        userId: users.id,
        userName: users.name,
        email: users.email,
      })
      .from(subscriptions)
      .innerJoin(plans, eq(plans.id, subscriptions.planId))
      .innerJoin(organizations, eq(organizations.id, subscriptions.organizationId))
      .innerJoin(users, eq(users.id, organizations.ownerUserId))
      .where(
        and(
          inArray(subscriptions.status, ['trialing', 'active']),
          eq(users.isActive, true),
          // Terms over for longer than a week are old news, for instance after the server was off
          gte(subscriptions.currentPeriodEnd, new Date(now.getTime() - 7 * DAY)),
          lte(subscriptions.currentPeriodEnd, new Date(now.getTime() + RENEWAL_WINDOW_MS))
        )
      );

    for (const row of rows) {
      const end = row.end!;
      const remaining = end.getTime() - now.getTime();
      const stage: Stage = remaining <= 0 ? 'over' : remaining <= DAY ? '1_day' : '7_days';
      // Whoever canceled already knows the date: only the end itself is announced
      if (row.canceledAt && stage !== 'over') continue;
      const key = `${row.organizationId}:${end.toISOString()}:${stage}`;
      // In the audit trail, not in the notifications: those can be deleted by the user
      const [sent] = await db
        .select({ id: auditLogs.id })
        .from(auditLogs)
        .where(and(eq(auditLogs.action, 'PLAN_TERM_NOTICE'), sql`${auditLogs.metadata}->>'key' = ${key}`))
        .limit(1);
      if (sent) continue;

      const { level, title, message } = describe(stage, row.status === 'trialing', row.planName, end, row.canceledAt !== null);
      await recordAudit({
        actor: { id: row.userId, email: row.email, name: row.userName },
        action: 'PLAN_TERM_NOTICE',
        entityType: 'organization',
        entityId: row.organizationId,
        description: title,
        metadata: { key, planSlug: row.planSlug, stage },
      });
      await db.insert(notifications).values({ userId: row.userId, type: 'PLAN_TERM', level, title, message, metadata: { planSlug: row.planSlug, stage } });
      stats.notices += 1;

      if (deliveryService.isEmailConfigured()) {
        await deliveryService
          .sendMail({
            to: row.email,
            subject: `${title} — FotoQREventos`,
            html: `
              <h2>${escapeHtml(title)}</h2>
              <p>Olá, ${escapeHtml(row.userName)}.</p>
              <p>${escapeHtml(message)}</p>
              <p><a href="${env.FRONTEND_URL}/planos">Ver meu plano</a></p>
            `,
          })
          .catch((error) => logger.error('[planos] Falha ao enviar aviso de vencimento:', error));
      }
    }
  } catch (error) {
    logger.error('[planos] Falha ao verificar os vencimentos:', error);
  } finally {
    running = false;
  }
  return stats;
}

export function startPlanTermJob(): void {
  setTimeout(() => void processPlanTerms(), 45_000).unref();
  setInterval(() => void processPlanTerms(), CHECK_INTERVAL_MS).unref();
}

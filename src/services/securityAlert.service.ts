import { and, eq, gte, inArray, sql, SQL } from 'drizzle-orm';
import { db } from '../config/database.js';
import { env } from '../config/env.js';
import { isSuperAdminEmail } from '../middleware/rbac.js';
import { auditLogs, notifications, users } from '../models/schema.js';
import { escapeHtml } from '../utils/html.js';
import { logger } from '../utils/logger.js';
import { AuditEntry, recordAudit } from './audit.service.js';
import { deliveryService } from './delivery.service.js';

type Level = 'info' | 'warning' | 'critical';
type Person = { id: number; name: string; email: string };

interface Alert {
  rule: string;
  /** What the alert is about: the same rule and subject alert once per hour. */
  subject: string;
  level: Level;
  title: string;
  message: string;
  /** Tell the super admins */
  admins: boolean;
  /** Tell the account owner */
  owner?: Person | null;
  /** Send e-mail besides the in-app notification */
  email: boolean;
}

const MINUTE = 60 * 1000;
const WINDOW = 15 * MINUTE;
const REPEAT_AFTER = 60 * MINUTE;
/** Whoever causes alerts on purpose must not turn the platform into a mail cannon. */
const MAX_EMAILS_PER_HOUR = 30;
const CHANGE_PASSWORD = 'Se não foi você, troque sua senha agora em "Minha conta" e ative a verificação em duas etapas.';

/**
 * Behind Netlify's proxy the address is only the visitor's when the redirects are signed (see
 * clientIp.ts). Without that, many visitors share one address and it proves little.
 */
const isAddressReliable = () => env.NODE_ENV !== 'production' || Boolean(env.NETLIFY_SIGNATURE_SECRET);

const device = (entry: AuditEntry) => String(entry.metadata?.device ?? 'aparelho não identificado');
const origin = (entry: AuditEntry) => `${device(entry)}${entry.ipAddress ? `, endereço ${entry.ipAddress}` : ''}`;
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

async function count(action: string, since: number, ...where: SQL[]): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(auditLogs)
    .where(and(eq(auditLogs.action, action), gte(auditLogs.createdAt, new Date(Date.now() - since)), ...where));
  return row.total;
}

const byEmail = (email: string) => sql`lower(${auditLogs.actorEmail}) = ${email.toLowerCase()}`;

async function findPerson(entry: AuditEntry): Promise<Person | null> {
  const id = entry.actor?.id;
  const email = entry.actor?.email;
  if (!id && !email) return null;
  const [person] = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(id ? eq(users.id, id) : and(sql`lower(${users.email}) = ${email!.toLowerCase()}`, sql`(${users.passwordHash} IS NOT NULL OR ${users.googleId} IS NOT NULL)`))
    .limit(1);
  return person ?? null;
}

/** Wrong passwords: many against one account, or one address going through many accounts. */
async function onLoginFailed(entry: AuditEntry): Promise<Alert[]> {
  const alerts: Alert[] = [];
  const email = entry.actor?.email;
  if (email) {
    const failures = await count('AUTH_LOGIN_FAILED', WINDOW, byEmail(email));
    const isAdmin = isSuperAdminEmail(email);
    if (failures >= (isAdmin ? 5 : 10)) {
      alerts.push({
        rule: 'password_guessing',
        subject: email.toLowerCase(),
        level: isAdmin ? 'critical' : 'warning',
        title: isAdmin ? 'Tentativas de entrar na conta de super admin' : 'Muitas senhas erradas na mesma conta',
        message: `${failures} senhas erradas para ${email} em 15 minutos. Última tentativa: ${origin(entry)}.`,
        admins: true,
        email: isAdmin,
      });
    }
  }
  if (entry.ipAddress) {
    const [row] = await db
      .select({ accounts: sql<number>`count(distinct lower(${auditLogs.actorEmail}))::int` })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.action, 'AUTH_LOGIN_FAILED'),
          eq(auditLogs.ipAddress, entry.ipAddress),
          gte(auditLogs.createdAt, new Date(Date.now() - WINDOW))
        )
      );
    if (row.accounts >= (isAddressReliable() ? 5 : 20)) {
      alerts.push({
        rule: 'many_accounts',
        subject: entry.ipAddress,
        level: 'critical',
        title: 'Um mesmo endereço está testando várias contas',
        message:
          `O endereço ${entry.ipAddress} errou a senha de ${row.accounts} contas diferentes em 15 minutos.` +
          (isAddressReliable() ? '' : ' Atenção: este endereço pode ser o do Netlify, compartilhado por vários visitantes.'),
        admins: true,
        email: true,
      });
    }
  }
  return alerts;
}

/** Why a login with the right password (or Google) must still be confirmed by e-mail, or null. */
async function findLoginSuspicion(
  user: { id: number; email: string },
  { device: name, ipAddress, isKnownBrowser }: { device: string; ipAddress: string | null; isKnownBrowser: boolean }
): Promise<string | null> {
  if ((await count('AUTH_LOGIN_FAILED', WINDOW, byEmail(user.email))) >= 5) return 'várias senhas erradas antes do acesso';
  if (isKnownBrowser) return null;
  const [history] = await db
    .select({
      logins: sql<number>`count(*)::int`,
      onDevice: sql<number>`count(*) filter (where ${auditLogs.metadata}->>'device' = ${name})::int`,
      onAddress: sql<number>`count(*) filter (where ${auditLogs.ipAddress} = ${ipAddress ?? ''})::int`,
    })
    .from(auditLogs)
    .where(and(eq(auditLogs.action, 'AUTH_LOGIN'), eq(auditLogs.userId, user.id), sql`${auditLogs.metadata}->>'device' is not null`));
  // The first login has nothing to be compared with
  if (history.logins === 0) return null;
  if (history.onDevice === 0) return 'aparelho novo';
  // An address that proves nothing cannot vouch for a browser never seen before
  if (!isAddressReliable()) return 'navegador novo';
  return history.onAddress === 0 ? 'navegador e rede novos' : null;
}

/** Successful login: after a series of errors, on a device never seen, or a super admin elsewhere. */
async function onLogin(entry: AuditEntry): Promise<Alert[]> {
  const person = await findPerson(entry);
  if (!person) return [];
  const alerts: Alert[] = [];

  const failures = await count('AUTH_LOGIN_FAILED', WINDOW, byEmail(person.email));
  if (failures >= 5) {
    alerts.push({
      rule: 'login_after_failures',
      subject: String(person.id),
      level: 'critical',
      title: 'Login feito depois de várias senhas erradas',
      message: `A conta ${person.email} foi acessada depois de ${failures} senhas erradas em 15 minutos. Acesso: ${origin(entry)}.`,
      admins: true,
      owner: person,
      email: true,
    });
  }

  const isAdmin = isSuperAdminEmail(person.email);
  const sameDevice = sql`${auditLogs.metadata}->>'device' = ${device(entry)}`;
  const [history] = await db
    .select({
      logins: sql<number>`count(*)::int`,
      onDevice: sql<number>`count(*) filter (where ${sameDevice})::int`,
      onAddress: sql<number>`count(*) filter (where ${auditLogs.ipAddress} = ${entry.ipAddress ?? ''})::int`,
    })
    .from(auditLogs)
    // Logins from before the device was recorded say nothing about it
    .where(and(eq(auditLogs.action, 'AUTH_LOGIN'), eq(auditLogs.userId, person.id), sql`${auditLogs.metadata}->>'device' is not null`));

  // The login being checked is already in the trail; the first one has nothing to be compared with
  if (history.logins > 1 && history.onDevice === 1) {
    alerts.push({
      rule: 'new_device',
      subject: `${person.id}:${device(entry)}`,
      level: 'warning',
      title: 'Acesso em um aparelho novo',
      message: `A conta ${person.email} entrou por um aparelho que ainda não tinha usado: ${origin(entry)}.`,
      admins: isAdmin,
      owner: person,
      // The PIN e-mail already told them about it
      email: !entry.metadata?.confirmedByPin,
    });
  } else if (isAdmin && isAddressReliable() && history.logins > 1 && history.onAddress === 1) {
    alerts.push({
      rule: 'admin_new_address',
      subject: `${person.id}:${entry.ipAddress}`,
      level: 'warning',
      title: 'Super admin entrou por uma rede nova',
      message: `A conta ${person.email} entrou por um endereço que ainda não tinha usado: ${origin(entry)}.`,
      admins: true,
      email: false,
    });
  }
  return alerts;
}

/** Right password and wrong code: someone else may know the password. */
async function onWrongCode(entry: AuditEntry): Promise<Alert[]> {
  const person = await findPerson(entry);
  if (!person) return [];
  const failures = await count(entry.action, WINDOW, eq(auditLogs.userId, person.id));
  if (failures < 3) return [];
  return [
    {
      rule: 'wrong_codes',
      subject: String(person.id),
      level: 'critical',
      title: 'Alguém pode saber a sua senha',
      message: `A senha da conta ${person.email} foi digitada certa, mas o código de verificação foi errado ${failures} vezes em 15 minutos. Origem: ${origin(entry)}.`,
      admins: true,
      owner: person,
      email: true,
    },
  ];
}

const ACCOUNT_CHANGES: Record<string, string> = {
  PASSWORD_CHANGE: 'A senha da sua conta foi alterada',
  PASSWORD_RESET: 'A senha da sua conta foi redefinida pelo link de e-mail',
  TWO_FACTOR_DISABLE: 'A verificação em duas etapas da sua conta foi desativada',
  GOOGLE_LINK: 'Uma conta Google foi vinculada à sua conta',
  GOOGLE_UNLINK: 'A conta Google foi desvinculada da sua conta',
};

/** Normal when the owner did it, serious otherwise: only the owner can tell. */
async function onAccountChange(entry: AuditEntry): Promise<Alert[]> {
  const person = await findPerson(entry);
  if (!person) return [];
  return [
    {
      rule: entry.action.toLowerCase(),
      subject: String(person.id),
      level: 'info',
      title: ACCOUNT_CHANGES[entry.action],
      message: `${ACCOUNT_CHANGES[entry.action]} (${person.email}). Origem: ${origin(entry)}.`,
      admins: entry.action === 'TWO_FACTOR_DISABLE' && isSuperAdminEmail(person.email),
      owner: person,
      email: true,
    },
  ];
}

async function onAccessDenied(entry: AuditEntry): Promise<Alert[]> {
  if (!entry.actor?.id) return [];
  const denials = await count('ACCESS_DENIED', WINDOW, eq(auditLogs.userId, entry.actor.id));
  if (denials < 5) return [];
  return [
    {
      rule: 'admin_probing',
      subject: String(entry.actor.id),
      level: 'critical',
      title: 'Conta sem permissão tentando abrir a administração',
      message: `${entry.actor.email} foi recusada ${plural(denials, 'vez', 'vezes')} na área de super admin em 15 minutos. Origem: ${origin(entry)}.`,
      admins: true,
      email: true,
    },
  ];
}

async function onStaffLinkFailed(entry: AuditEntry): Promise<Alert[]> {
  if (!entry.ipAddress) return [];
  const failures = await count('STAFF_LINK_FAILED', WINDOW, eq(auditLogs.ipAddress, entry.ipAddress));
  if (failures < (isAddressReliable() ? 10 : 40)) return [];
  return [
    {
      rule: 'staff_link_guessing',
      subject: entry.ipAddress,
      level: 'warning',
      title: 'Muitos links de DJ ou leitor inválidos',
      message: `O endereço ${entry.ipAddress} abriu ${failures} links de acesso inválidos em 15 minutos.`,
      admins: true,
      email: false,
    },
  ];
}

/** Many reports or photo files taken out in a short time. */
async function onExport(entry: AuditEntry): Promise<Alert[]> {
  if (!entry.actor?.id) return [];
  const exports = await count('DATA_EXPORT', REPEAT_AFTER, eq(auditLogs.userId, entry.actor.id));
  if (exports < 20) return [];
  return [
    {
      rule: 'mass_export',
      subject: String(entry.actor.id),
      level: 'warning',
      title: 'Muitos dados baixados pela mesma conta',
      message: `${entry.actor.email} baixou ${exports} relatórios ou arquivos de fotos em 1 hora. Origem: ${origin(entry)}.`,
      admins: true,
      email: false,
    },
  ];
}

const RULES: Record<string, (entry: AuditEntry) => Promise<Alert[]>> = {
  AUTH_LOGIN_FAILED: onLoginFailed,
  AUTH_LOGIN: onLogin,
  AUTH_2FA_FAILED: onWrongCode,
  AUTH_PIN_FAILED: onWrongCode,
  PASSWORD_CHANGE: onAccountChange,
  PASSWORD_RESET: onAccountChange,
  TWO_FACTOR_DISABLE: onAccountChange,
  GOOGLE_LINK: onAccountChange,
  GOOGLE_UNLINK: onAccountChange,
  ACCESS_DENIED: onAccessDenied,
  STAFF_LINK_FAILED: onStaffLinkFailed,
  DATA_EXPORT: onExport,
};

async function listSuperAdmins(): Promise<Person[]> {
  const emails = (env.SUPER_ADMIN_EMAIL ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (emails.length === 0) return [];
  return db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(and(inArray(sql`lower(${users.email})`, emails), eq(users.isActive, true)));
}

let sentEmails: number[] = [];

async function sendEmail(to: Person, alert: Alert, message: string, isOwner: boolean): Promise<void> {
  if (!deliveryService.isEmailConfigured()) return;
  sentEmails = sentEmails.filter((at) => at > Date.now() - REPEAT_AFTER);
  if (sentEmails.length >= MAX_EMAILS_PER_HOUR) {
    logger.warn(`[alertas] Limite de ${MAX_EMAILS_PER_HOUR} e-mails por hora atingido: "${alert.title}" ficou só no sistema.`);
    return;
  }
  sentEmails.push(Date.now());
  const path = isOwner ? '/conta' : '/admin/auditoria?tipo=alertas';
  await deliveryService
    .sendMail({
      to: to.email,
      subject: `${alert.title} — FotoQREventos`,
      html: `
        <h2>${escapeHtml(alert.title)}</h2>
        <p>Olá, ${escapeHtml(to.name)}.</p>
        <p>${escapeHtml(message)}</p>
        <p>Data: ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })} (horário de Brasília)</p>
        <p><a href="${env.FRONTEND_URL}${path}">${isOwner ? 'Abrir minha conta' : 'Ver os alertas'}</a></p>
      `,
    })
    .catch((error) => logger.error('[alertas] Falha ao enviar e-mail de alerta:', error));
}

async function raise(alert: Alert, entry: AuditEntry): Promise<void> {
  const key = `${alert.rule}:${alert.subject}`;
  const recent = await count('SECURITY_ALERT', REPEAT_AFTER, sql`${auditLogs.metadata}->>'key' = ${key}`);
  // A change to the account is news every time; the others are the same story going on
  if (recent > 0 && alert.level !== 'info') return;

  await recordAudit({
    // An alert about an address is not about the last account it tried
    actor: alert.owner ?? (alert.subject === entry.ipAddress ? null : entry.actor),
    ipAddress: entry.ipAddress,
    action: 'SECURITY_ALERT',
    entityType: 'security',
    entityId: alert.owner?.id ?? null,
    description: `${alert.title}. ${alert.message}`,
    metadata: { key, rule: alert.rule, level: alert.level, device: entry.metadata?.device },
  });
  logger.warn(`[alertas] ${alert.title} (${alert.rule})`);

  const recipients = new Map<number, { person: Person; isOwner: boolean }>();
  if (alert.admins) for (const person of await listSuperAdmins()) recipients.set(person.id, { person, isOwner: false });
  if (alert.owner) recipients.set(alert.owner.id, { person: alert.owner, isOwner: true });

  for (const { person, isOwner } of recipients.values()) {
    const message = isOwner ? `${alert.message} ${CHANGE_PASSWORD}` : alert.message;
    await db.insert(notifications).values({
      userId: person.id,
      type: 'SECURITY_ALERT',
      level: alert.level,
      title: alert.title,
      message,
      metadata: { rule: alert.rule },
    });
    if (alert.email) await sendEmail(person, alert, message, isOwner);
  }
}

// One at a time, so that simultaneous attempts do not raise the same alert twice
let queue: Promise<void> = Promise.resolve();

export const securityAlertService = {
  findLoginSuspicion,

  /** Checks an access that was just recorded. Returns at once and never throws. */
  check(entry: AuditEntry): void {
    const rule = RULES[entry.action];
    if (!rule) return;
    queue = queue.then(async () => {
      try {
        for (const alert of await rule(entry)) await raise(alert, entry);
      } catch (error) {
        logger.error(`[alertas] Falha ao verificar o acesso (${entry.action}):`, error);
      }
    });
  },

  /** Resolves when every access recorded so far was checked (tests). */
  idle: (): Promise<void> => queue,
};

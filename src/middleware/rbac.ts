import { Request, Response, NextFunction } from 'express';
import { db } from '../config/database.js';
import { events, eventUsers, eventReaders, organizationMembers, PlanFeatures } from '../models/schema.js';
import { eq, and } from 'drizzle-orm';
import { env } from '../config/env.js';
import { MAX_DB_ID } from '../utils/dbErrors.js';
import { planService } from '../services/plan.service.js';

export interface EventAccessContext {
  eventId: number;
  isOwner: boolean;
  isAdmin: boolean;
  isReader: boolean;
}

// Extend Request to include event access context
declare global {
  namespace Express {
    interface Request {
      eventAccess?: EventAccessContext;
    }
  }
}

export const rbacService = {
  /**
   * Resolves numeric event ID from string parameter (numeric ID or UUID).
   */
  async resolveEventId(idOrUuid: string): Promise<number | null> {
    if (!idOrUuid) return null;

    if (/^\d+$/.test(idOrUuid)) {
      const numericId = parseInt(idOrUuid, 10);
      if (numericId > MAX_DB_ID) return null;
      const [event] = await db
        .select({ id: events.id })
        .from(events)
        .where(eq(events.id, numericId))
        .limit(1);
      return event ? event.id : null;
    }

    // Look up by UUID
    const [event] = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.uuid, idOrUuid))
      .limit(1);

    return event ? event.id : null;
  },

  /**
   * Inspects all event roles for a given user and event.
   */
  async getEventAccess(userId: number, eventId: number): Promise<EventAccessContext> {
    const [event] = await db
      .select({ id: events.id, userId: events.userId, organizationId: events.organizationId })
      .from(events)
      .where(eq(events.id, eventId))
      .limit(1);

    if (!event) {
      return {
        eventId,
        isOwner: false,
        isAdmin: false,
        isReader: false,
      };
    }

    const isOwner = event.userId === userId;

    let orgMemberRole: string | null = null;
    if (event.organizationId) {
      const [orgMember] = await db
        .select({ role: organizationMembers.role })
        .from(organizationMembers)
        .where(
          and(
            eq(organizationMembers.organizationId, event.organizationId),
            eq(organizationMembers.userId, userId)
          )
        )
        .limit(1);
      orgMemberRole = orgMember?.role ?? null;
    }

    // Check co-admin / staff in event_users
    const [collab] = await db
      .select({ role: eventUsers.role })
      .from(eventUsers)
      .where(and(eq(eventUsers.eventId, eventId), eq(eventUsers.userId, userId)))
      .limit(1);

    const isAdmin =
      isOwner ||
      orgMemberRole === 'owner' ||
      orgMemberRole === 'admin' ||
      (collab ? collab.role === 'admin' : false);

    // Check reader in event_readers
    const [reader] = await db
      .select({ active: eventReaders.active })
      .from(eventReaders)
      .where(and(eq(eventReaders.eventId, eventId), eq(eventReaders.userId, userId)))
      .limit(1);

    const isReader =
      isAdmin ||
      orgMemberRole === 'operator' ||
      (reader ? reader.active : false);

    return {
      eventId,
      isOwner: isOwner || orgMemberRole === 'owner',
      isAdmin,
      isReader,
    };
  },
};

export const { resolveEventId, getEventAccess } = rbacService;

/**
 * Returns true if the email matches one of the emails defined in SUPER_ADMIN_EMAIL.
 */
export function isSuperAdminEmail(email?: string): boolean {
  if (!email || !env.SUPER_ADMIN_EMAIL) return false;
  const configured = env.SUPER_ADMIN_EMAIL.split(',').map((e) => e.trim().toLowerCase());
  return configured.includes(email.trim().toLowerCase());
}

/**
 * Whether the user is a super admin. Only the e-mails in SUPER_ADMIN_EMAIL are: the role stored in
 * the database (or carried by an old login token) is never trusted for it, so a stale
 * 'super_admin'/'platform_admin' role grants nothing. `role` is kept for call-site compatibility.
 */
export function isSuperOrPlatformAdmin(_role?: string, email?: string): boolean {
  return isSuperAdminEmail(email);
}

/**
 * Role exposed for a user: 'super_admin' for the configured e-mails; any other account claiming a
 * super/platform admin role is treated as a regular user.
 */
export function effectiveRole(role: string | null | undefined, email?: string): string {
  if (isSuperAdminEmail(email)) return 'super_admin';
  if (!role || role === 'super_admin' || role === 'platform_admin') return 'user';
  return role;
}

/**
 * True when the user may manage the event (owner, co-admin, super admin or platform admin).
 * Used by routes addressed by guest/invitation id instead of event id.
 */
export async function canAdminEvent(user: { id: number; role?: string; email?: string } | undefined, eventId: number): Promise<boolean> {
  if (!user) return false;
  if (isSuperOrPlatformAdmin(user.role, user.email)) return true;
  const access = await rbacService.getEventAccess(user.id, eventId);
  return access.isAdmin;
}

/**
 * Middleware: Requires platform administrator or super admin privileges.
 */
export function requirePlatformAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({
      success: false,
      error: 'Autenticação necessária.',
    });
    return;
  }

  if (!isSuperOrPlatformAdmin(req.user.role, req.user.email)) {
    res.status(403).json({
      success: false,
      error: 'Acesso negado. Requer privilégios de Administrador da Plataforma.',
    });
    return;
  }

  next();
}

/**
 * Middleware: Requires Event Admin (Owner, Co-admin, Super Admin, or Platform Admin).
 */
export async function requireEventAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.user) {
      res.status(401).json({
        success: false,
        error: 'Autenticação necessária.',
      });
      return;
    }

    const rawParam = (req.params.eventId || req.params.id) as string;
    if (!rawParam) {
      res.status(400).json({
        success: false,
        error: 'Identificador do evento não informado.',
      });
      return;
    }

    const eventId = await rbacService.resolveEventId(rawParam);
    if (!eventId) {
      res.status(404).json({
        success: false,
        error: 'Evento não encontrado.',
      });
      return;
    }

    if (isSuperOrPlatformAdmin(req.user.role, req.user.email)) {
      req.eventAccess = {
        eventId,
        isOwner: true,
        isAdmin: true,
        isReader: true,
      };
      return next();
    }

    const access = await rbacService.getEventAccess(req.user.id, eventId);
    if (!access.isAdmin) {
      res.status(403).json({
        success: false,
        error: 'Acesso negado. Você não possui permissão de administração para este evento.',
      });
      return;
    }

    req.eventAccess = access;
    next();
  } catch (error) {
    next(error);
  }
}

/**
 * Middleware: Requires Event Reader (Reader, Event Admin, Super Admin, or Platform Admin).
 */
export async function requireEventReader(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.user) {
      res.status(401).json({
        success: false,
        error: 'Autenticação necessária.',
      });
      return;
    }

    const rawParam = (req.params.eventId || req.params.id || req.body?.eventId) as string;
    if (!rawParam) {
      res.status(400).json({
        success: false,
        error: 'Identificador do evento não informado.',
      });
      return;
    }

    const eventId = await rbacService.resolveEventId(String(rawParam));
    if (!eventId) {
      res.status(404).json({
        success: false,
        error: 'Evento não encontrado.',
      });
      return;
    }

    if (isSuperOrPlatformAdmin(req.user.role, req.user.email)) {
      req.eventAccess = {
        eventId,
        isOwner: true,
        isAdmin: true,
        isReader: true,
      };
      return next();
    }

    const access = await rbacService.getEventAccess(req.user.id, eventId);
    if (!access.isReader) {
      res.status(403).json({
        success: false,
        error: 'Acesso negado. Você não possui permissão de leitor de QR Code para este evento.',
      });
      return;
    }

    req.eventAccess = access;
    next();
  } catch (error) {
    next(error);
  }
}

/**
 * Middleware: Requires the event's owning organization plan to include a given feature.
 * Must run after requireEventAdmin or requireEventReader (uses req.eventAccess.eventId).
 */
export function requireEventFeature(feature: keyof PlanFeatures, errorMessage?: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (isSuperOrPlatformAdmin(req.user?.role, req.user?.email)) {
        return next();
      }

      const eventId = req.eventAccess?.eventId;
      if (!eventId) {
        return next();
      }

      const ctx = await planService.getEventContext(eventId);
      if (!ctx) {
        return next();
      }

      if (!ctx.plan.features[feature]) {
        res.status(403).json({
          success: false,
          code: 'FEATURE_NOT_IN_PLAN',
          error:
            errorMessage ||
            `Este recurso não está disponível no plano atual (${ctx.plan.name}). Faça upgrade para uma conta Empresa de Eventos.`,
        });
        return;
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}

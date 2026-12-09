import { Router, Request, Response, NextFunction } from 'express';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { authenticateToken } from '../middleware/auth.js';
import { db } from '../config/database.js';
import { notifications } from '../models/schema.js';

const router = Router();

router.get('/', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const items = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, req.user!.id))
      .orderBy(desc(notifications.createdAt))
      .limit(50);
    const unreadResult = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(notifications)
      .where(and(eq(notifications.userId, req.user!.id), isNull(notifications.readAt)));
    res.json({ success: true, data: items, unreadCount: unreadResult[0]?.count ?? 0 });
  } catch (error) {
    next(error);
  }
});

router.patch('/:id/read', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ success: false, error: 'Notificação inválida.' });
      return;
    }
    await db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(and(eq(notifications.id, id), eq(notifications.userId, req.user!.id)));
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

/** Most notifications one bulk delete may name; the list itself shows at most 50. */
const MAX_BULK_DELETE = 100;

/**
 * DELETE /api/notifications
 * Deletes every notification of the signed-in user.
 */
router.delete('/', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const deleted = await db
      .delete(notifications)
      .where(eq(notifications.userId, req.user!.id))
      .returning({ id: notifications.id });
    res.json({ success: true, deleted: deleted.length, message: 'Notificações excluídas.' });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/notifications/delete
 * Body: { ids: number[] } — deletes the listed notifications that belong to the signed-in user.
 */
router.post('/delete', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ids: unknown = req.body?.ids;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > MAX_BULK_DELETE ||
      !ids.every((id) => Number.isSafeInteger(id) && (id as number) > 0)
    ) {
      res.status(400).json({
        success: false,
        error: `Informe de 1 a ${MAX_BULK_DELETE} IDs de notificação válidos.`,
      });
      return;
    }

    const deleted = await db
      .delete(notifications)
      .where(and(inArray(notifications.id, ids as number[]), eq(notifications.userId, req.user!.id)))
      .returning({ id: notifications.id });
    res.json({ success: true, deleted: deleted.length, message: 'Notificações excluídas.' });
  } catch (error) {
    next(error);
  }
});

router.delete('/:id', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawId = String(req.params.id);
    if (!/^\d+$/.test(rawId)) {
      res.status(400).json({ success: false, error: 'ID de notificação inválido.' });
      return;
    }

    const id = Number(rawId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      res.status(400).json({ success: false, error: 'ID de notificação inválido.' });
      return;
    }

    const [deleted] = await db
      .delete(notifications)
      .where(and(eq(notifications.id, id), eq(notifications.userId, req.user!.id)))
      .returning({ id: notifications.id });

    if (!deleted) {
      res.status(404).json({ success: false, error: 'Notificação não encontrada.' });
      return;
    }

    res.json({ success: true, message: 'Notificação excluída.' });
  } catch (error) {
    next(error);
  }
});

router.post('/read-all', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    await db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(and(eq(notifications.userId, req.user!.id), isNull(notifications.readAt)));
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

export default router;

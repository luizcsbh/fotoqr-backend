import { Router, Request, Response, NextFunction } from 'express';
import { authenticateToken } from '../middleware/auth.js';
import { canAdminEvent, isSuperOrPlatformAdmin } from '../middleware/rbac.js';
import { eventService } from '../services/event.service.js';
import { satisfactionSurveyService } from '../services/satisfactionSurvey.service.js';

const router = Router();

router.post('/events/:id/guests/early-link', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!isSuperOrPlatformAdmin(req.user?.role, req.user?.email)) {
      res.status(403).json({ success: false, error: 'Somente o Superadmin pode antecipar este link de teste.' });
      return;
    }

    const event = await eventService.getEventByIdOrUuid(
      req.params.id as string,
      req.user!.id,
      req.user?.role,
      req.user?.email
    );
    if (!event || !(await canAdminEvent({ id: req.user!.id, role: req.user?.role, email: req.user?.email }, event.id))) {
      res.status(404).json({ success: false, error: 'Evento não encontrado.' });
      return;
    }

    const guestName = typeof req.body?.guestName === 'string' ? req.body.guestName.trim() : '';
    if (!guestName || req.body?.confirmEarlyAccess !== true) {
      res.status(400).json({ success: false, error: 'Informe o convidado e confirme a antecipação do link.' });
      return;
    }

    const data = await satisfactionSurveyService.createEarlySurveyLink(
      event.id,
      guestName,
      req.user!.id,
      req.ip
    );
    res.status(201).json({
      success: true,
      message: 'Link antecipado de teste criado; respostas serão contabilizadas nas métricas.',
      data,
    });
  } catch (error) {
    next(error);
  }
});

router.get('/events/:id', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const event = await eventService.getEventByIdOrUuid(
      req.params.id as string,
      req.user!.id,
      req.user?.role,
      req.user?.email
    );
    if (!event || !(await canAdminEvent({ id: req.user!.id, role: req.user?.role, email: req.user?.email }, event.id))) {
      res.status(404).json({ success: false, error: 'Evento não encontrado.' });
      return;
    }

    res.status(200).json({ success: true, data: await satisfactionSurveyService.getOwnerSurvey(event.id) });
  } catch (error) {
    next(error);
  }
});

router.put('/events/:id', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const event = await eventService.getEventByIdOrUuid(
      req.params.id as string,
      req.user!.id,
      req.user?.role,
      req.user?.email
    );
    if (!event || !(await canAdminEvent({ id: req.user!.id, role: req.user?.role, email: req.user?.email }, event.id))) {
      res.status(404).json({ success: false, error: 'Evento não encontrado.' });
      return;
    }

    const criteria = req.body?.criteria;
    if (
      !Array.isArray(criteria) ||
      criteria.some(
        (criterion) =>
          !criterion ||
          typeof criterion.title !== 'string' ||
          typeof criterion.active !== 'boolean' ||
          (criterion.id !== undefined && (!Number.isInteger(criterion.id) || criterion.id < 1))
      )
    ) {
      res.status(400).json({ success: false, error: 'A lista de serviços da pesquisa é inválida.' });
      return;
    }

    const data = await satisfactionSurveyService.updateCriteria(event.id, criteria);
    res.status(200).json({ success: true, message: 'Pesquisa de satisfação atualizada.', data });
  } catch (error) {
    next(error);
  }
});

router.get('/public/:token', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const token = String(req.params.token ?? '');
    const survey = await satisfactionSurveyService.getPublicSurvey(token);
    if (!survey) {
      res.status(404).json({ success: false, error: 'Pesquisa não encontrada ou indisponível.' });
      return;
    }
    res.status(200).json({ success: true, data: survey });
  } catch (error) {
    next(error);
  }
});

router.post('/public/:token', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ratings = req.body?.ratings;
    if (
      !Array.isArray(ratings) ||
      ratings.some(
        (rating) =>
          !rating ||
          !Number.isInteger(rating.criterionId) ||
          !Number.isInteger(rating.rating)
      )
    ) {
      res.status(400).json({ success: false, error: 'As avaliações enviadas são inválidas.' });
      return;
    }
    await satisfactionSurveyService.submitPublicSurvey(
      String(req.params.token ?? ''),
      ratings,
      req.body?.comment
    );
    res.status(200).json({ success: true, message: 'Obrigado por avaliar os serviços do evento.' });
  } catch (error) {
    next(error);
  }
});

export default router;

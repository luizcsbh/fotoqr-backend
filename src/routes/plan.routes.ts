import { Router, Request, Response, NextFunction } from 'express';
import { authenticateToken } from '../middleware/auth.js';
import { planService } from '../services/plan.service.js';
import { organizationService } from '../services/organization.service.js';
import { quotaService } from '../services/quota.service.js';
import { auditContext, recordAudit } from '../services/audit.service.js';

const router = Router();

/**
 * GET /api/plans
 * Public catalog of available plans (personal & event company tiers with storage & AI quotas).
 */
router.get('/plans', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const list = await planService.listPublicPlans();
    res.status(200).json({ success: true, data: list });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/plans/me
 * Returns the authenticated user's organization, active plan, entitlements, and usage counters.
 */
router.get('/plans/me', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const context = await planService.getAccountContextForUser(req.user!.id);
    res.status(200).json({ success: true, data: context });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/plans/recalculate
 * Forces recalculation of active events and storage usage for the authenticated workspace.
 */
router.post('/plans/recalculate', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { organizationId } = await planService.ensureUserOrganization(req.user!.id);
    await quotaService.recalculateUsage(organizationId);
    const context = await planService.getAccountContextForUser(req.user!.id);
    res.status(200).json({ success: true, data: context });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/plans/migration-preview?planSlug=...
 * Evaluates blockers, warnings, and effects before migrating to another plan.
 */
router.get('/plans/migration-preview', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const planSlug = typeof req.query.planSlug === 'string' ? req.query.planSlug.trim() : '';
    if (!planSlug) {
      res.status(400).json({ success: false, error: 'Informe o plano de destino (planSlug).' });
      return;
    }
    const preview = await planService.previewPlanMigration(req.user!.id, planSlug);
    res.status(200).json({ success: true, data: preview });
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /api/plans/account-type
 * Converts an account between 'personal' and 'company' following the plan migration policy.
 */
router.patch('/plans/account-type', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { accountType, companyName, acceptPolicy } = req.body ?? {};
    if (accountType !== 'personal' && accountType !== 'company') {
      res.status(400).json({
        success: false,
        error: 'Informe um tipo de conta válido: "personal" ou "company".',
      });
      return;
    }

    const prev = await planService.getAccountContextForUser(req.user!.id).catch(() => null);
    const { context, migration } = await planService.switchAccountType(
      req.user!.id,
      accountType,
      companyName,
      Boolean(acceptPolicy)
    );

    await recordAudit({
      ...auditContext(req),
      action: 'PLAN_MIGRATION',
      entityType: 'organization',
      entityId: context.organization.id,
      description: `Migração de plano: ${prev?.plan.slug ?? '-'} -> ${context.plan.slug}`,
      metadata: { fromPlan: prev?.plan.slug, toPlan: context.plan.slug, ...migration },
    });

    res.status(200).json({
      success: true,
      message:
        accountType === 'company'
          ? 'Conta convertida para Empresa de Eventos com o plano Empresa Pro!'
          : 'Conta alterada para Uso Pessoal.',
      data: context,
      migration,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/plans/select
 * Allows the workspace owner to migrate between plans under the plan migration policy.
 */
router.post('/plans/select', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { planSlug, companyName, acceptPolicy } = req.body ?? {};
    if (typeof planSlug !== 'string' || !planSlug.trim()) {
      res.status(400).json({
        success: false,
        error: 'Informe o plano desejado (planSlug).',
      });
      return;
    }

    const prev = await planService.getAccountContextForUser(req.user!.id).catch(() => null);
    const { context, migration } = await planService.selectPlanForUser(
      req.user!.id,
      planSlug.trim(),
      companyName,
      Boolean(acceptPolicy)
    );

    await recordAudit({
      ...auditContext(req),
      action: 'PLAN_MIGRATION',
      entityType: 'organization',
      entityId: context.organization.id,
      description: `Migração de plano: ${prev?.plan.slug ?? '-'} -> ${context.plan.slug}`,
      metadata: { fromPlan: prev?.plan.slug, toPlan: context.plan.slug, ...migration },
    });

    res.status(200).json({
      success: true,
      message: `Plano "${context.plan.name}" ativado com sucesso!`,
      data: context,
      migration,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/organizations/members
 * Lists team members in the user's organization.
 */
router.get('/organizations/members', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await organizationService.listMembers(req.user!.id);
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/organizations/members
 * Adds an existing user to the company workspace (subject to plan maxMembers).
 */
router.post('/organizations/members', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { email, role } = req.body ?? {};
    const member = await organizationService.addMember(req.user!.id, email, role);
    res.status(201).json({ success: true, data: member, message: 'Membro adicionado à equipe.' });
  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /api/organizations/members/:memberId
 */
router.delete('/organizations/members/:memberId', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const memberId = parseInt(String(req.params.memberId), 10);
    if (!Number.isInteger(memberId) || memberId <= 0) {
      res.status(400).json({ success: false, error: 'ID de membro inválido.' });
      return;
    }
    await organizationService.removeMember(req.user!.id, memberId);
    res.status(200).json({ success: true, message: 'Membro removido da equipe.' });
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /api/organizations/profile
 * Updates company name and tax document (CPF/CNPJ).
 */
router.patch('/organizations/profile', authenticateToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { name, document } = req.body ?? {};
    await organizationService.updateCompanyProfile(req.user!.id, name, document);
    const context = await planService.getAccountContextForUser(req.user!.id);
    res.status(200).json({ success: true, data: context, message: 'Dados do workspace atualizados.' });
  } catch (error) {
    next(error);
  }
});

export default router;

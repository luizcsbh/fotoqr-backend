import { Router, Request, Response, NextFunction } from 'express';
import { env } from '../config/env.js';
import { authenticateToken } from '../middleware/auth.js';
import { googleLoginLimiter, googleSignupLimiter, twoFactorLimiter } from '../middleware/rateLimiter.js';
import { recordAccess } from '../services/accessLog.service.js';
import { generateJWT } from '../services/auth.service.js';
import { billingService } from '../services/billing.service.js';
import { googleAuthService } from '../services/googleAuth.service.js';
import { twoFactorService } from '../services/twoFactor.service.js';
import { serializeUserWithPlan, setAuthCookie } from '../utils/authSession.js';
import { HttpError } from '../utils/httpError.js';

const router = Router();

const handle = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store');
  fn(req, res).catch(next);
};

/** GET /api/auth/google/config — clientId null: Google sign-in is off. */
router.get('/config', (_req, res) => {
  res.status(200).json({ success: true, data: { clientId: env.GOOGLE_CLIENT_ID ?? null } });
});

/**
 * POST /api/auth/google — logs in and, with `signup`, creates the account when there is none.
 * Body: { credential, signup?: { accountType, companyName, planSlug } }
 */
router.post(
  '/',
  googleLoginLimiter,
  googleSignupLimiter,
  handle(async (req, res) => {
    const { credential, signup } = req.body ?? {};
    const options = signup && typeof signup === 'object' ? signup : undefined;
    if (typeof options?.planSlug === 'string' && options.planSlug) {
      await billingService.assertPlanDoesNotRequirePayment(options.planSlug);
    }
    try {
      const { user, isNew } = await googleAuthService.signIn(credential, options);
      if (await twoFactorService.isEnabled(user.id)) {
        res.status(200).json({ success: true, twoFactorRequired: true, challengeToken: twoFactorService.createChallenge(user) });
        return;
      }
      setAuthCookie(res, generateJWT(user));
      await recordAccess(req, {
        actor: { id: user.id, email: user.email, name: user.name },
        action: isNew ? 'USER_REGISTER' : 'AUTH_LOGIN',
        entityType: 'user',
        entityId: user.id,
        description: isNew
          ? `Nova conta criada com o Google (${user.accountType === 'company' ? 'Empresa de Eventos' : 'Uso Pessoal'})`
          : 'Login realizado com o Google',
      });
      res.status(isNew ? 201 : 200).json({ success: true, user: await serializeUserWithPlan(user) });
    } catch (error) {
      if (error instanceof HttpError && error.code === 'ACCOUNT_DISABLED') {
        await recordAccess(req, {
          actor: null,
          action: 'AUTH_LOGIN_BLOCKED',
          entityType: 'user',
          description: 'Login com o Google recusado: conta desativada',
        });
      }
      throw error;
    }
  })
);

router.use(authenticateToken);

/** GET /api/auth/google */
router.get(
  '/',
  handle(async (req, res) => {
    res.status(200).json({ success: true, data: await googleAuthService.getStatus(req.user!.id) });
  })
);

/** POST /api/auth/google/link — Body: { password, credential } */
router.post(
  '/link',
  twoFactorLimiter,
  handle(async (req, res) => {
    const user = await googleAuthService.link(req.user!.id, req.body?.password, req.body?.credential);
    await recordAccess(req, {
      action: 'GOOGLE_LINK',
      entityType: 'user',
      entityId: user.id,
      description: `Conta Google vinculada (${user.googleEmail})`,
    });
    res.status(200).json({ success: true, message: 'Conta Google vinculada.' });
  })
);

/** POST /api/auth/google/unlink — Body: { password } */
router.post(
  '/unlink',
  twoFactorLimiter,
  handle(async (req, res) => {
    const user = await googleAuthService.unlink(req.user!.id, req.body?.password);
    await recordAccess(req, {
      action: 'GOOGLE_UNLINK',
      entityType: 'user',
      entityId: user.id,
      description: 'Conta Google desvinculada',
    });
    // Every other session ends; this one gets a fresh cookie
    setAuthCookie(res, generateJWT(user, { mfa: req.user!.mfa }));
    res.status(200).json({ success: true, message: 'Conta Google desvinculada. As outras sessões foram encerradas.' });
  })
);

export default router;

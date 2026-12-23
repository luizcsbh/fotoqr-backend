import { Router, Request, Response, NextFunction } from 'express';
import { authenticateToken } from '../middleware/auth.js';
import { twoFactorLimiter, twoFactorLoginLimiter } from '../middleware/rateLimiter.js';
import { auditContext, recordAudit } from '../services/audit.service.js';
import { generateJWT } from '../services/auth.service.js';
import { twoFactorService } from '../services/twoFactor.service.js';
import { HttpError } from '../utils/httpError.js';
import { serializeUserWithPlan, setAuthCookie } from '../utils/authSession.js';

const router = Router();

const handle = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => {
  // Secrets and recovery codes must not stay in any cache
  res.setHeader('Cache-Control', 'no-store');
  fn(req, res).catch(next);
};

const audit = (req: Request, action: string, description: string) =>
  recordAudit({ ...auditContext(req), action, entityType: 'user', entityId: req.user!.id, description });

/** POST /api/auth/2fa/login — second step of the login. Body: { challengeToken, code } */
router.post(
  '/login',
  twoFactorLoginLimiter,
  handle(async (req, res) => {
    const { challengeToken, code } = req.body ?? {};
    try {
      const { user, method } = await twoFactorService.completeLogin(challengeToken, code);
      setAuthCookie(res, generateJWT(user, { mfa: true }));
      await recordAudit({
        actor: { id: user.id, email: user.email, name: user.name },
        ipAddress: auditContext(req).ipAddress,
        action: 'AUTH_LOGIN',
        entityType: 'user',
        entityId: user.id,
        description: method === 'app' ? 'Login realizado com verificação em duas etapas' : 'Login realizado com código de recuperação',
      });
      res.status(200).json({ success: true, user: await serializeUserWithPlan(user) });
    } catch (error) {
      const challenge = twoFactorService.readChallenge(challengeToken);
      if (challenge && error instanceof HttpError && error.statusCode === 400) {
        await recordAudit({
          actor: { id: challenge.id },
          ipAddress: auditContext(req).ipAddress,
          action: 'AUTH_2FA_FAILED',
          entityType: 'user',
          entityId: challenge.id,
          description: 'Senha correta, mas código de verificação inválido',
        });
      }
      throw error;
    }
  })
);

router.use(authenticateToken);

/** GET /api/auth/2fa */
router.get(
  '/',
  handle(async (req, res) => {
    res.status(200).json({ success: true, data: await twoFactorService.getStatus(req.user!) });
  })
);

/** POST /api/auth/2fa/setup — Body: { password } */
router.post(
  '/setup',
  twoFactorLimiter,
  handle(async (req, res) => {
    res.status(200).json({ success: true, data: await twoFactorService.startSetup(req.user!.id, req.body?.password) });
  })
);

/** POST /api/auth/2fa/enable — Body: { code } */
router.post(
  '/enable',
  twoFactorLimiter,
  handle(async (req, res) => {
    const { user, recoveryCodes } = await twoFactorService.enable(req.user!.id, req.body?.code);
    await audit(req, 'TWO_FACTOR_ENABLE', 'Verificação em duas etapas ativada');
    setAuthCookie(res, generateJWT(user, { mfa: true }));
    res.status(200).json({ success: true, data: { recoveryCodes } });
  })
);

/** POST /api/auth/2fa/disable — Body: { password, code } */
router.post(
  '/disable',
  twoFactorLimiter,
  handle(async (req, res) => {
    const user = await twoFactorService.disable(req.user!.id, req.body?.password, req.body?.code);
    await audit(req, 'TWO_FACTOR_DISABLE', 'Verificação em duas etapas desativada');
    setAuthCookie(res, generateJWT(user));
    res.status(200).json({ success: true, message: 'Verificação em duas etapas desativada.' });
  })
);

/** POST /api/auth/2fa/recovery-codes — replaces every code. Body: { password, code } */
router.post(
  '/recovery-codes',
  twoFactorLimiter,
  handle(async (req, res) => {
    const recoveryCodes = await twoFactorService.regenerateRecoveryCodes(req.user!.id, req.body?.password, req.body?.code);
    await audit(req, 'TWO_FACTOR_RECOVERY_CODES', 'Novos códigos de recuperação gerados');
    res.status(200).json({ success: true, data: { recoveryCodes } });
  })
);

export default router;

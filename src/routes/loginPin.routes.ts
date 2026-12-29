import { Router, Request, Response, NextFunction } from 'express';
import { loginPinLimiter } from '../middleware/rateLimiter.js';
import { recordAccess } from '../services/accessLog.service.js';
import { generateJWT } from '../services/auth.service.js';
import { loginPinService } from '../services/loginPin.service.js';
import { describeOrigin } from '../services/secondStep.service.js';
import { serializeUserWithPlan, setAuthCookie } from '../utils/authSession.js';
import { HttpError } from '../utils/httpError.js';

const router = Router();

const handle = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store');
  fn(req, res).catch(next);
};

/** POST /api/auth/pin — confirms a suspicious login. Body: { challengeToken, pin } */
router.post(
  '/',
  loginPinLimiter,
  handle(async (req, res) => {
    const { challengeToken, pin } = req.body ?? {};
    try {
      const user = await loginPinService.complete(challengeToken, pin);
      setAuthCookie(res, generateJWT(user));
      await recordAccess(req, {
        actor: { id: user.id, email: user.email, name: user.name },
        action: 'AUTH_LOGIN',
        entityType: 'user',
        entityId: user.id,
        description: 'Login confirmado com o PIN enviado por e-mail',
        metadata: { confirmedByPin: true },
      });
      res.status(200).json({ success: true, user: await serializeUserWithPlan(user) });
    } catch (error) {
      const challenge = loginPinService.readChallenge(challengeToken);
      if (challenge && error instanceof HttpError && error.code === 'WRONG_PIN') {
        await recordAccess(req, {
          actor: { id: challenge.id },
          action: 'AUTH_PIN_FAILED',
          entityType: 'user',
          entityId: challenge.id,
          description: 'PIN de confirmação incorreto',
        });
      }
      throw error;
    }
  })
);

/** POST /api/auth/pin/resend — Body: { challengeToken }. Answers with the new challengeToken. */
router.post(
  '/resend',
  loginPinLimiter,
  handle(async (req, res) => {
    const challengeToken = await loginPinService.resend(req.body?.challengeToken, describeOrigin(req));
    res.status(200).json({ success: true, challengeToken });
  })
);

export default router;

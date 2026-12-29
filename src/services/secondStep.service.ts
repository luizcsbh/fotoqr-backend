import { Request } from 'express';
import { User } from '../models/schema.js';
import { describeDevice } from '../utils/device.js';
import { isKnownBrowser } from '../utils/knownBrowser.js';
import { logger } from '../utils/logger.js';
import { recordAccess } from './accessLog.service.js';
import { loginPinService, maskEmail } from './loginPin.service.js';
import { securityAlertService } from './securityAlert.service.js';
import { twoFactorService } from './twoFactor.service.js';

export const describeOrigin = (req: Request): string => describeDevice(req.get('user-agent'));

/**
 * What is still missing after the password or Google was right, to be answered instead of opening the
 * session: the code of the app, for who turned it on, or a PIN by e-mail when the login is suspicious.
 */
export async function requiredSecondStep(req: Request, user: User): Promise<Record<string, unknown> | null> {
  if (await twoFactorService.isEnabled(user.id)) {
    return { twoFactorRequired: true, challengeToken: twoFactorService.createChallenge(user) };
  }

  const reason = await securityAlertService.findLoginSuspicion(user, {
    device: describeOrigin(req),
    ipAddress: req.ip?.slice(0, 45) ?? null,
    isKnownBrowser: isKnownBrowser(req, user),
  });
  if (!reason) return null;
  if (!loginPinService.isAvailable()) {
    logger.warn(`Login suspeito (${reason}) sem PIN: o envio de e-mail não está configurado.`);
    return null;
  }

  const challengeToken = await loginPinService.start(user, describeOrigin(req));
  await recordAccess(req, {
    actor: { id: user.id, email: user.email, name: user.name },
    action: 'AUTH_PIN_SENT',
    entityType: 'user',
    entityId: user.id,
    description: `Acesso suspeito: PIN enviado por e-mail (${reason})`,
  });
  return { pinRequired: true, challengeToken, email: maskEmail(user.email) };
}

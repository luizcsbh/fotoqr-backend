import { Request } from 'express';
import { isIPv6 } from 'node:net';
import jwt from 'jsonwebtoken';
import rateLimit, { Options } from 'express-rate-limit';
import { env } from '../config/env.js';
import { extractToken } from './auth.js';
import { recordAccess } from '../services/accessLog.service.js';
import { loginPinService } from '../services/loginPin.service.js';
import { twoFactorService } from '../services/twoFactor.service.js';

/** An IPv6 connection owns a whole /64, so its addresses count as one. */
function ipKey(req: Request): string {
  const ip = req.ip ?? 'unknown';
  if (!isIPv6(ip) || ip.startsWith('::ffff:')) return ip;
  const [head, tail = ''] = ip.split('::');
  const groups = head.split(':').filter(Boolean);
  const missing = 8 - groups.length - tail.split(':').filter(Boolean).length;
  return [...groups, ...(ip.includes('::') ? Array(missing).fill('0') : [])].slice(0, 4).join(':');
}

/** People behind the same address (venue Wi-Fi, proxy) do not share a budget once signed in. */
function sessionKey(req: Request): string {
  const token = extractToken(req);
  if (!token) return ipKey(req);
  try {
    const { id } = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }) as { id: number };
    return `${ipKey(req)}|user:${id}`;
  } catch {
    return ipKey(req);
  }
}

function accountKey(req: Request): string {
  const email: unknown = req.body?.email;
  return typeof email === 'string' ? email.trim().toLowerCase().slice(0, 255) : 'invalid';
}

/**
 * Rate limiter specifically for public photo uploads to prevent flooding or abuse.
 * Uses MAX_UPLOADS_PER_MINUTE from env.
 */
export const uploadLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: env.MAX_UPLOADS_PER_MINUTE,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Limite de uploads atingido. Por favor, aguarde um minuto antes de enviar mais fotos.',
  },
});

const GALLERY_PATH = /^\/api\/events\/[^/?]+\/gallery(\?|$)/;

/** Public gallery (guests and Telão): generous, it is read-only and polled. */
export const galleryLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Muitas atualizações da galeria. Aguarde alguns segundos.' },
});

/** Guest messages on the wall: a few per minute per network is plenty for a party. */
export const messageLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Muitos recados enviados em sequência. Aguarde um minuto e tente de novo.' },
});

/**
 * General API rate limiter for standard endpoints.
 */
export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300, // 300 requests per 15 minutes per IP (and per signed-in user on that IP)
  keyGenerator: sessionKey,
  // The public gallery has its own limiter: a Telão refreshes it every few seconds, usually on the
  // same venue Wi-Fi (same IP) as the guests, and must not eat their budget
  skip: (req) => req.method === 'GET' && GALLERY_PATH.test(req.originalUrl),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Muitas requisições originadas deste IP. Por favor, tente novamente mais tarde.',
  },
});

const MINUTE = 60 * 1000;

/** Records the moment someone is blocked: once per window, however much they insist. */
const blockedHandler: Options['handler'] = async (req, res, _next, options) => {
  const usage = (req as Request & { rateLimit?: { limit: number; used: number } }).rateLimit;
  if (usage && usage.used === usage.limit + 1) {
    const email: unknown = req.body?.email;
    await recordAccess(req, {
      ...(!req.user && { actor: typeof email === 'string' ? { id: 0, email: email.trim().toLowerCase().slice(0, 255) } : null }),
      action: 'AUTH_RATE_LIMITED',
      entityType: 'user',
      description: `Bloqueio temporário por excesso de tentativas em ${req.baseUrl}${req.path}`,
    });
  }
  res.status(options.statusCode).json(options.message);
};

/** Limiter that only counts requests that failed. */
const failureLimiter = (windowMs: number, max: number, keyGenerator: Options['keyGenerator'], error: string) =>
  rateLimit({
    windowMs,
    max,
    keyGenerator,
    skipSuccessfulRequests: true,
    handler: blockedHandler,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error },
  });

const TOO_MANY_LOGINS = 'Muitas tentativas de autenticação. Aguarde alguns minutos e tente novamente.';
const TOO_MANY_SIGNUPS = 'Muitas tentativas de cadastro a partir desta rede. Tente novamente em uma hora.';

/**
 * Wrong passwords: 10 per account from one address, 30 per account from anywhere (attack spread over
 * many addresses) and 100 per address (one password tried on many accounts). The last one is loose
 * because an address may be shared: one person's mistakes must not lock the others out.
 */
export const loginLimiters = [
  failureLimiter(15 * MINUTE, 10, (req) => `${ipKey(req as Request)}|${accountKey(req as Request)}`, TOO_MANY_LOGINS),
  failureLimiter(15 * MINUTE, 30, (req) => accountKey(req as Request), TOO_MANY_LOGINS),
  failureLimiter(15 * MINUTE, 100, (req) => ipKey(req as Request), TOO_MANY_LOGINS),
];

export const resetPasswordLimiters = [
  failureLimiter(15 * MINUTE, 10, (req) => accountKey(req as Request), TOO_MANY_LOGINS),
  failureLimiter(15 * MINUTE, 50, (req) => ipKey(req as Request), TOO_MANY_LOGINS),
];

/** Guessing the current password from an open session. Must run after authenticateToken. */
export const changePasswordLimiter = failureLimiter(
  15 * MINUTE,
  10,
  (req) => String((req as Request).user!.id),
  'Muitas tentativas de trocar a senha. Aguarde alguns minutos e tente novamente.'
);

const TOO_MANY_CODES = 'Muitas tentativas de verificação. Aguarde alguns minutos e tente novamente.';

/** Six digits are few: 10 wrong codes per account, wherever they come from. */
export const twoFactorLoginLimiter = failureLimiter(
  15 * MINUTE,
  10,
  (req) => {
    const challenge = twoFactorService.readChallenge((req as Request).body?.challengeToken);
    return challenge ? `user:${challenge.id}` : ipKey(req as Request);
  },
  TOO_MANY_CODES
);

/** Each PIN has its own limit; this one covers PINs asked for in sequence. */
export const loginPinLimiter = failureLimiter(
  15 * MINUTE,
  15,
  (req) => {
    const challenge = loginPinService.readChallenge((req as Request).body?.challengeToken);
    return challenge ? `user:${challenge.id}` : ipKey(req as Request);
  },
  TOO_MANY_CODES
);

/** Password and codes typed in the settings (two-step verification and Google account). Must run after authenticateToken. */
export const twoFactorLimiter = failureLimiter(15 * MINUTE, 10, (req) => String((req as Request).user!.id), TOO_MANY_CODES);

/**
 * Sign-up tells whether an e-mail already has an account (unavoidable without e-mail confirmation),
 * so failures get a tighter budget: testing a list of e-mails becomes impractically slow.
 */
export const registerLimiters = [
  failureLimiter(60 * MINUTE, 10, (req) => ipKey(req as Request), TOO_MANY_SIGNUPS),
  rateLimit({
    windowMs: 60 * MINUTE,
    max: 30,
    keyGenerator: (req) => ipKey(req as Request),
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: TOO_MANY_SIGNUPS },
  }),
];

/** Refused Google logins. Loose: there is nothing to guess, the token is signed by Google. */
export const googleLoginLimiter = failureLimiter(15 * MINUTE, 50, (req) => ipKey(req as Request), TOO_MANY_LOGINS);

export const googleSignupLimiter = rateLimit({
  windowMs: 60 * MINUTE,
  max: 30,
  keyGenerator: (req) => ipKey(req as Request),
  skip: (req) => !req.body?.signup,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: TOO_MANY_SIGNUPS },
});

export const FORGOT_PASSWORD_ANSWER = {
  success: true,
  message: 'Se este e-mail estiver cadastrado, você receberá as instruções em breve.',
};

/** Recovery e-mails: 3 per hour to the same person, with the usual answer once the limit is reached. */
export const forgotPasswordLimiters = [
  rateLimit({
    windowMs: 15 * MINUTE,
    max: 50,
    keyGenerator: (req) => ipKey(req as Request),
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: TOO_MANY_LOGINS },
  }),
  rateLimit({
    windowMs: 60 * MINUTE,
    max: 3,
    keyGenerator: (req) => accountKey(req as Request),
    standardHeaders: false,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(200).json(FORGOT_PASSWORD_ANSWER);
    },
  }),
];

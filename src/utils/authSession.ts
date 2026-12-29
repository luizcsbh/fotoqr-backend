import { Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { effectiveRole } from '../middleware/rbac.js';
import { User } from '../models/schema.js';
import { planService } from '../services/plan.service.js';
import { rememberBrowser } from './knownBrowser.js';
import { logger } from './logger.js';

export function setAuthCookie(res: Response, token: string): void {
  rememberBrowser(res, jwt.decode(token) as { id: number; tv?: number });
  res.cookie('fotoqr_token', token, {
    httpOnly: true,
    secure: env.NODE_ENV === 'production',
    sameSite: env.NODE_ENV === 'production' ? 'none' : 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/',
  });
}

export async function serializeUserWithPlan(user: User) {
  let accountContext = null;
  try {
    accountContext = await planService.getAccountContextForUser(user.id);
  } catch (err) {
    logger.warn('Não foi possível carregar contexto de plano do usuário:', err);
  }

  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: effectiveRole(user.role, user.email),
    accountType: accountContext?.accountType ?? (user.accountType === 'company' ? 'company' : 'personal'),
    avatarUrl: user.avatarUrl,
    createdAt: user.createdAt,
    ...(accountContext && {
      organization: accountContext.organization,
      plan: accountContext.plan,
      subscription: accountContext.subscription,
      usage: accountContext.usage,
    }),
  };
}

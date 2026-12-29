import { createPublicKey, KeyObject } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { HttpError } from './httpError.js';
import { logger } from './logger.js';

const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const HOUR = 60 * 60 * 1000;
/** A made-up key id must not turn every request into a call to Google. */
const MIN_REFRESH_MS = 60 * 1000;

export interface GoogleIdentity {
  /** Permanent id of the Google account; the e-mail may change */
  id: string;
  email: string;
  name: string;
}

let cache: { keys: Map<string, KeyObject>; at: number } = { keys: new Map(), at: 0 };

export function clearGoogleKeyCache(): void {
  cache = { keys: new Map(), at: 0 };
}

async function findKey(kid: string): Promise<KeyObject | undefined> {
  const age = Date.now() - cache.at;
  const key = cache.keys.get(kid);
  if ((key && age < HOUR) || age < MIN_REFRESH_MS) return key;
  try {
    const response = await fetch(CERTS_URL, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { keys } = (await response.json()) as { keys: Array<{ kid: string } & Record<string, unknown>> };
    cache = {
      keys: new Map(keys.map((jwk) => [jwk.kid, createPublicKey({ key: jwk as never, format: 'jwk' })])),
      at: Date.now(),
    };
  } catch (error) {
    logger.error('Falha ao buscar as chaves públicas do Google:', error);
    throw new HttpError('Não foi possível falar com o Google agora. Tente novamente em instantes.', 503);
  }
  return cache.keys.get(kid);
}

/** Checks the ID token given by the Google button: signature, expiry, issuer and that it is for this site. */
export async function verifyGoogleCredential(credential: unknown): Promise<GoogleIdentity> {
  if (!env.GOOGLE_CLIENT_ID) throw new HttpError('O login com Google não está disponível.', 503);

  const invalid = new HttpError('Não foi possível confirmar sua conta Google. Tente novamente.', 401);
  const token = typeof credential === 'string' ? credential : '';
  const kid = jwt.decode(token, { complete: true })?.header.kid;
  const key = kid ? await findKey(kid) : undefined;
  if (!key) throw invalid;

  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(token, key, {
      algorithms: ['RS256'],
      audience: env.GOOGLE_CLIENT_ID,
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      clockTolerance: 30,
    }) as jwt.JwtPayload;
  } catch {
    throw invalid;
  }

  const { sub, email, email_verified: isEmailVerified, name } = payload;
  if (!sub || typeof email !== 'string' || !email) throw invalid;
  if (isEmailVerified !== true) throw new HttpError('Confirme o e-mail da sua conta Google antes de usá-la aqui.', 403);
  const normalizedEmail = email.trim().toLowerCase();
  const trimmedName = typeof name === 'string' ? name.trim().slice(0, 255) : '';
  return { id: sub, email: normalizedEmail, name: trimmedName.length >= 2 ? trimmedName : normalizedEmail.slice(0, 255) };
}

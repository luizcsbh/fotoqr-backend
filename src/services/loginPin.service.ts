import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { and, eq, gt, gte, isNull, lt, lte, sql } from 'drizzle-orm';
import { db } from '../config/database.js';
import { env } from '../config/env.js';
import { loginPins, User, users } from '../models/schema.js';
import { escapeHtml } from '../utils/html.js';
import { HttpError } from '../utils/httpError.js';
import { logger } from '../utils/logger.js';
import { deliveryService } from './delivery.service.js';

const MINUTE = 60 * 1000;
const VALID_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const MAX_SENDS = 3;
const RESEND_AFTER_MS = MINUTE;
/** Whoever has the password must not be able to flood the owner's mailbox. */
const MAX_PINS_PER_HOUR = 5;
// Signed with a key of its own, so it can never be used as a session token
const CHALLENGE_SECRET = `${env.JWT_SECRET}:login-pin`;

const EXPIRED = 'Este código expirou ou já foi usado. Entre novamente para receber outro.';

type Challenge = { id: number; tv: number; pin: number };

const newPin = (): string => crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
/** Keyed: a plain hash of 6 digits could be reversed by trying them all. */
const hashPin = (userId: number, pin: string): string =>
  crypto.createHmac('sha256', CHALLENGE_SECRET).update(`${userId}:${pin}`).digest('hex');
const expiry = (): Date => new Date(Date.now() + VALID_MINUTES * MINUTE);
const sign = (user: User, pin: number): string =>
  jwt.sign({ id: user.id, tv: user.tokenVersion, pin } satisfies Challenge, CHALLENGE_SECRET, { expiresIn: `${VALID_MINUTES}m` });

/** "lu***@exemplo.com": enough to know which mailbox to open. */
export const maskEmail = (email: string): string => email.replace(/^(.{1,2})[^@]*/, '$1***');

async function sendPin(user: User, pin: string, origin: string): Promise<void> {
  try {
    await deliveryService.sendMail({
      to: user.email,
      subject: 'Confirme que é você — FotoQREventos',
      html: `
        <h2>Confirme que é você</h2>
        <p>Olá, ${escapeHtml(user.name)}.</p>
        <p>Alguém tentou entrar na sua conta de um jeito diferente do habitual (${escapeHtml(origin)}). Se foi você, digite este código na tela de login:</p>
        <p style="font-size: 32px; font-weight: 700; letter-spacing: 8px; margin: 24px 0;">${pin}</p>
        <p>Ele vale por ${VALID_MINUTES} minutos. Não passe este código para ninguém: nossa equipe nunca pede.</p>
        <p><strong>Não foi você?</strong> Ninguém entra sem este código, mas a pessoa pode saber a sua senha.
        <a href="${env.FRONTEND_URL}/esqueci-a-senha">Troque a senha agora</a>.</p>
      `,
    });
  } catch (error) {
    logger.error('Falha ao enviar o PIN de confirmação do login:', error);
    throw new HttpError('Precisamos confirmar que é você, mas não conseguimos enviar o código por e-mail. Tente novamente em alguns minutos.', 503);
  }
}

async function findChallengedUser(challenge: Challenge | null): Promise<User> {
  const [user] = challenge ? await db.select().from(users).where(eq(users.id, challenge.id)).limit(1) : [];
  // A password change or a deactivation since the first step cancels it
  if (!challenge || !user?.isActive || user.tokenVersion !== challenge.tv) throw new HttpError(EXPIRED, 401);
  return user;
}

export const loginPinService = {
  /** Without e-mail there is no way to send the PIN: better than locking everyone out. */
  isAvailable: (): boolean => deliveryService.isEmailConfigured(),

  /** Sends a new PIN. Returns the proof that the first step was right, exchanged for a session with the PIN. */
  async start(user: User, origin: string): Promise<string> {
    await db.delete(loginPins).where(and(eq(loginPins.userId, user.id), lt(loginPins.createdAt, new Date(Date.now() - 24 * 60 * MINUTE))));
    const [{ recent }] = await db
      .select({ recent: sql<number>`count(*)::int` })
      .from(loginPins)
      .where(and(eq(loginPins.userId, user.id), gte(loginPins.createdAt, new Date(Date.now() - 60 * MINUTE))));
    if (recent >= MAX_PINS_PER_HOUR) {
      throw new HttpError('Muitos códigos enviados para o seu e-mail. Aguarde uma hora e tente novamente.', 429);
    }
    const pin = newPin();
    const [row] = await db
      .insert(loginPins)
      .values({ userId: user.id, pinHash: hashPin(user.id, pin), expiresAt: expiry() })
      .returning({ id: loginPins.id });
    await sendPin(user, pin, origin);
    return sign(user, row.id);
  },

  readChallenge(token: unknown): Challenge | null {
    try {
      return jwt.verify(String(token ?? ''), CHALLENGE_SECRET, { algorithms: ['HS256'] }) as Challenge;
    } catch {
      return null;
    }
  },

  /** Replaces the PIN. The wrong attempts already made keep counting. */
  async resend(challengeToken: unknown, origin: string): Promise<string> {
    const challenge = this.readChallenge(challengeToken);
    const user = await findChallengedUser(challenge);
    const pin = newPin();
    const updated = await db
      .update(loginPins)
      .set({ pinHash: hashPin(user.id, pin), sends: sql`${loginPins.sends} + 1`, sentAt: new Date(), expiresAt: expiry() })
      .where(
        and(
          eq(loginPins.id, challenge!.pin),
          eq(loginPins.userId, user.id),
          isNull(loginPins.usedAt),
          lt(loginPins.attempts, MAX_ATTEMPTS),
          lt(loginPins.sends, MAX_SENDS),
          lte(loginPins.sentAt, new Date(Date.now() - RESEND_AFTER_MS))
        )
      )
      .returning({ id: loginPins.id });
    if (updated.length === 0) {
      throw new HttpError('Ainda não é possível reenviar. Aguarde um minuto ou entre novamente para receber outro código.', 429);
    }
    await sendPin(user, pin, origin);
    return sign(user, challenge!.pin);
  },

  async complete(challengeToken: unknown, pin: unknown): Promise<User> {
    const challenge = this.readChallenge(challengeToken);
    const user = await findChallengedUser(challenge);
    const text = typeof pin === 'string' ? pin.replace(/\s/g, '') : '';
    if (!/^\d{6}$/.test(text)) throw new HttpError('Digite os 6 números do código.', 400);

    // The attempt is counted in the same statement that reads the PIN: parallel guesses count too
    const [row] = await db
      .update(loginPins)
      .set({ attempts: sql`${loginPins.attempts} + 1` })
      .where(
        and(
          eq(loginPins.id, challenge!.pin),
          eq(loginPins.userId, user.id),
          isNull(loginPins.usedAt),
          lt(loginPins.attempts, MAX_ATTEMPTS),
          gt(loginPins.expiresAt, new Date())
        )
      )
      .returning({ pinHash: loginPins.pinHash, attempts: loginPins.attempts });
    if (!row) throw new HttpError(EXPIRED, 401);
    if (!crypto.timingSafeEqual(Buffer.from(row.pinHash), Buffer.from(hashPin(user.id, text)))) {
      const left = MAX_ATTEMPTS - row.attempts;
      throw new HttpError(
        left > 0
          ? `Código incorreto. ${left === 1 ? 'Resta 1 tentativa' : `Restam ${left} tentativas`}.`
          : 'Código incorreto. Entre novamente para receber outro.',
        left > 0 ? 400 : 401,
        'WRONG_PIN'
      );
    }
    const used = await db
      .update(loginPins)
      .set({ usedAt: new Date() })
      .where(and(eq(loginPins.id, challenge!.pin), eq(loginPins.pinHash, row.pinHash), isNull(loginPins.usedAt)))
      .returning({ id: loginPins.id });
    if (used.length === 0) throw new HttpError(EXPIRED, 401);
    return user;
  },
};

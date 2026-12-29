import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { and, eq, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '../config/database.js';
import { env } from '../config/env.js';
import { forgetTokenVersion } from '../middleware/auth.js';
import { isSuperAdminEmail } from '../middleware/rbac.js';
import { User, userRecoveryCodes, users, userTwoFactor } from '../models/schema.js';
import { HttpError } from '../utils/httpError.js';
import { base32Encode, generateTotpSecret, matchTotpStep, otpauthUrl } from '../utils/totp.js';

const ISSUER = 'FotoQR';
const RECOVERY_CODE_COUNT = 10;
// Signed with a key of its own, so it can never be used as a session token
const CHALLENGE_SECRET = `${env.JWT_SECRET}:2fa-challenge`;

const WRONG_CODE = 'Código inválido ou já utilizado. Aguarde o próximo código do aplicativo e tente de novo.';

const normalizeRecoveryCode = (code: string): string => code.toUpperCase().replace(/[^A-Z2-7]/g, '');
const hashRecoveryCode = (code: string): string => crypto.createHash('sha256').update(normalizeRecoveryCode(code)).digest('hex');

async function findUser(userId: number): Promise<User> {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) throw new HttpError('Usuário não encontrado.', 404);
  return user;
}

export async function requirePassword(userId: number, password: unknown): Promise<User> {
  const user = await findUser(userId);
  if (!user.passwordHash) {
    throw new HttpError('Sua conta ainda não tem senha. Crie uma em "Minha conta" para continuar.', 400, 'PASSWORD_NOT_SET');
  }
  if (typeof password !== 'string' || !(await bcrypt.compare(password, user.passwordHash))) {
    throw new HttpError('A senha está incorreta.', 400);
  }
  return user;
}

/** Replaces every recovery code. They are shown once: only the hashes are stored. */
async function issueRecoveryCodes(tx: Pick<typeof db, 'insert' | 'delete'>, userId: number): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () =>
    base32Encode(crypto.randomBytes(10)).match(/.{4}/g)!.join('-')
  );
  await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
  await tx.insert(userRecoveryCodes).values(codes.map((code) => ({ userId, codeHash: hashRecoveryCode(code) })));
  return codes;
}

/** Marks the step as used in the same statement that checks it: a code works once, even in parallel. */
async function consumeTotp(userId: number, code: string, isPending = false): Promise<boolean> {
  const state = isPending ? isNull(userTwoFactor.enabledAt) : isNotNull(userTwoFactor.enabledAt);
  const [row] = await db
    .select({ secret: userTwoFactor.secret })
    .from(userTwoFactor)
    .where(and(eq(userTwoFactor.userId, userId), state))
    .limit(1);
  const step = row ? matchTotpStep(row.secret, code) : null;
  if (!row || step === null) return false;
  const used = await db
    .update(userTwoFactor)
    .set({ lastUsedStep: step })
    .where(
      and(eq(userTwoFactor.userId, userId), state, or(isNull(userTwoFactor.lastUsedStep), lt(userTwoFactor.lastUsedStep, step)))
    )
    .returning({ id: userTwoFactor.id });
  return used.length === 1;
}

async function consumeRecoveryCode(userId: number, code: string): Promise<boolean> {
  const used = await db
    .update(userRecoveryCodes)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(userRecoveryCodes.userId, userId),
        eq(userRecoveryCodes.codeHash, hashRecoveryCode(code)),
        isNull(userRecoveryCodes.usedAt)
      )
    )
    .returning({ id: userRecoveryCodes.id });
  return used.length === 1;
}

/** Accepts the 6 digits of the app or a recovery code. Returns which one was used. */
async function requireCode(userId: number, code: unknown): Promise<'app' | 'recovery'> {
  const text = typeof code === 'string' ? code.replace(/\s/g, '') : '';
  if (/^\d{6}$/.test(text)) {
    if (await consumeTotp(userId, text)) return 'app';
  } else if (normalizeRecoveryCode(text).length === 16 && (await consumeRecoveryCode(userId, text))) {
    return 'recovery';
  }
  throw new HttpError(WRONG_CODE, 400);
}

export const twoFactorService = {
  async isEnabled(userId: number): Promise<boolean> {
    const [row] = await db
      .select({ id: userTwoFactor.id })
      .from(userTwoFactor)
      .where(and(eq(userTwoFactor.userId, userId), isNotNull(userTwoFactor.enabledAt)))
      .limit(1);
    return Boolean(row);
  },

  async getStatus(user: { id: number; email: string }) {
    const enabled = await this.isEnabled(user.id);
    const [{ count }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(userRecoveryCodes)
      .where(and(eq(userRecoveryCodes.userId, user.id), isNull(userRecoveryCodes.usedAt)));
    return { enabled, required: isSuperAdminEmail(user.email), recoveryCodesLeft: enabled ? count : 0 };
  },

  /** Creates the secret to add to the app. Nothing changes at login until enable() confirms a code. */
  async startSetup(userId: number, password: unknown) {
    const user = await requirePassword(userId, password);
    const secret = generateTotpSecret();
    const saved = await db
      .insert(userTwoFactor)
      .values({ userId, secret })
      .onConflictDoUpdate({
        target: userTwoFactor.userId,
        set: { secret, lastUsedStep: null },
        setWhere: isNull(userTwoFactor.enabledAt),
      })
      .returning({ id: userTwoFactor.id });
    if (saved.length === 0) throw new HttpError('A verificação em duas etapas já está ativada.', 409);
    return { secret, otpauthUrl: otpauthUrl(secret, user.email, ISSUER) };
  },

  /** Turns 2FA on and ends every other session, which were opened with the password alone. */
  async enable(userId: number, code: unknown): Promise<{ user: User; recoveryCodes: string[] }> {
    const text = typeof code === 'string' ? code.replace(/\s/g, '') : '';
    if (!(await consumeTotp(userId, text, true))) throw new HttpError(WRONG_CODE, 400);
    const result = await db.transaction(async (tx) => {
      const enabled = await tx
        .update(userTwoFactor)
        .set({ enabledAt: new Date() })
        .where(and(eq(userTwoFactor.userId, userId), isNull(userTwoFactor.enabledAt)))
        .returning({ id: userTwoFactor.id });
      if (enabled.length === 0) throw new HttpError('A verificação em duas etapas já está ativada.', 409);
      const recoveryCodes = await issueRecoveryCodes(tx, userId);
      const [user] = await tx
        .update(users)
        .set({ tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning();
      return { user, recoveryCodes };
    });
    forgetTokenVersion(userId);
    return result;
  },

  async disable(userId: number, password: unknown, code: unknown): Promise<User> {
    const user = await requirePassword(userId, password);
    if (isSuperAdminEmail(user.email)) {
      throw new HttpError('A verificação em duas etapas é obrigatória para o super admin.', 403);
    }
    await requireCode(userId, code);
    await db.transaction(async (tx) => {
      await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
      await tx.delete(userTwoFactor).where(eq(userTwoFactor.userId, userId));
    });
    return user;
  },

  async regenerateRecoveryCodes(userId: number, password: unknown, code: unknown): Promise<string[]> {
    await requirePassword(userId, password);
    await requireCode(userId, code);
    return db.transaction((tx) => issueRecoveryCodes(tx, userId));
  },

  /** Proof, valid for 5 minutes, that the first step (password or Google) was right; exchanged for a session with a code. */
  createChallenge(user: User): string {
    return jwt.sign({ id: user.id, tv: user.tokenVersion }, CHALLENGE_SECRET, { expiresIn: '5m' });
  },

  readChallenge(token: unknown): { id: number; tv: number } | null {
    try {
      return jwt.verify(String(token ?? ''), CHALLENGE_SECRET, { algorithms: ['HS256'] }) as { id: number; tv: number };
    } catch {
      return null;
    }
  },

  async completeLogin(challengeToken: unknown, code: unknown): Promise<{ user: User; method: 'app' | 'recovery' }> {
    const challenge = this.readChallenge(challengeToken);
    const user = challenge ? await findUser(challenge.id) : null;
    // A password change or a deactivation since the first step cancels it
    if (!challenge || !user?.isActive || user.tokenVersion !== challenge.tv) {
      throw new HttpError('Sua tentativa de login expirou. Entre novamente.', 401);
    }
    return { user, method: await requireCode(user.id, code) };
  },
};

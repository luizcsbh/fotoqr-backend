import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { db } from '../config/database.js';
import { forgetTokenVersion } from '../middleware/auth.js';
import { User, users } from '../models/schema.js';
import { isUniqueViolation } from '../utils/dbErrors.js';
import { verifyGoogleCredential } from '../utils/googleToken.js';
import { HttpError } from '../utils/httpError.js';
import { createAccount, findLoginAccount, resolveSignupPlan, SignupOptions } from './auth.service.js';
import { requirePassword } from './twoFactor.service.js';

export const googleAuthService = {
  /**
   * Finds the account linked to the Google account or, with `signup`, creates one. An account that
   * already has this e-mail is never linked by itself: sign-up does not confirm e-mails, so someone
   * else may have created it. Its password must be typed first (see link).
   */
  async signIn(credential: unknown, signup?: SignupOptions): Promise<{ user: User; isNew: boolean }> {
    const google = await verifyGoogleCredential(credential);

    const [linked] = await db.select().from(users).where(eq(users.googleId, google.id)).limit(1);
    if (linked) {
      if (!linked.isActive) {
        throw new HttpError('Esta conta foi desativada. Fale com o administrador da plataforma.', 403, 'ACCOUNT_DISABLED');
      }
      return { user: linked, isNew: false };
    }

    if (await findLoginAccount(google.email)) {
      throw new HttpError(
        'Já existe uma conta com este e-mail. Entre com a sua senha uma vez para vincular o Google a ela.',
        409,
        'GOOGLE_LINK_REQUIRED'
      );
    }
    if (!signup) {
      throw new HttpError(
        'Ainda não há uma conta com este Google. Escolha um plano para criar a sua.',
        404,
        'GOOGLE_ACCOUNT_NOT_FOUND'
      );
    }

    const plan = await resolveSignupPlan(signup);
    const user = await createAccount(
      { email: google.email, name: google.name, googleId: google.id, googleEmail: google.email },
      plan,
      signup.companyName
    );
    return { user, isNew: true };
  },

  async getStatus(userId: number) {
    const [user] = await db
      .select({ email: users.googleEmail, googleId: users.googleId, hasPassword: sql<boolean>`${users.passwordHash} IS NOT NULL` })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user) throw new HttpError('Usuário não encontrado.', 404);
    return { linked: Boolean(user.googleId), email: user.email, hasPassword: user.hasPassword };
  },

  /** The password is asked for because a linked Google account opens this one from then on. */
  async link(userId: number, password: unknown, credential: unknown): Promise<User> {
    await requirePassword(userId, password);
    const google = await verifyGoogleCredential(credential);
    try {
      const [user] = await db
        .update(users)
        .set({ googleId: google.id, googleEmail: google.email, updatedAt: new Date() })
        .where(and(eq(users.id, userId), isNull(users.googleId)))
        .returning();
      if (!user) throw new HttpError('Sua conta já tem uma conta Google vinculada. Desvincule-a antes de usar outra.', 409);
      return user;
    } catch (error) {
      if (isUniqueViolation(error)) throw new HttpError('Esta conta Google já está vinculada a outra conta do FotoQR.', 409);
      throw error;
    }
  },

  /** Only with a password, or nobody could log in again. Ends every session, like a password change. */
  async unlink(userId: number, password: unknown): Promise<User> {
    await requirePassword(userId, password);
    const [user] = await db
      .update(users)
      .set({ googleId: null, googleEmail: null, tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: new Date() })
      .where(and(eq(users.id, userId), isNotNull(users.googleId), isNotNull(users.passwordHash)))
      .returning();
    if (!user) throw new HttpError('Sua conta não tem uma conta Google vinculada.', 409);
    forgetTokenVersion(userId);
    return user;
  },
};

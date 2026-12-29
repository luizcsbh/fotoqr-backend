import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { randomUUID, randomBytes } from 'node:crypto';
import { and, eq, gt, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { db } from '../config/database.js';
import { users, User, passwordResetTokens, AccountType } from '../models/schema.js';
import { env } from '../config/env.js';
import { AuthUser } from '../middleware/auth.js';
import { logger } from '../utils/logger.js';
import { deliveryService } from './delivery.service.js';
import { escapeHtml } from '../utils/html.js';
import { isUniqueViolation } from '../utils/dbErrors.js';
import { isObviousPassword } from '../utils/commonPasswords.js';
import { forgetTokenVersion } from '../middleware/auth.js';
import { effectiveRole, isSuperAdminEmail } from '../middleware/rbac.js';
import { planService } from './plan.service.js';

export interface SignupOptions {
  accountType?: AccountType;
  companyName?: string;
  planSlug?: string;
}

export interface PasswordRegistration extends SignupOptions {
  name: string;
  email: string;
  password: string;
}

/** Accounts someone can log in to. DJ/reader accounts opened only by an exclusive link have neither. */
const canLogIn = sql`(${users.passwordHash} IS NOT NULL OR ${users.googleId} IS NOT NULL)`;

export class AuthServiceError extends Error {
  constructor(message: string, public readonly statusCode: number) {
    super(message);
    this.name = 'AuthServiceError';
  }
}

/** Hash (same cost as the real ones) of a discarded random password. */
const UNUSABLE_PASSWORD_HASH = '$2a$12$BHGlZPUMy7rzdZnZcBIn1un4szJdU6hIMlytsDH4b1.oWYHYP4iWC';

const OBVIOUS_PASSWORD_MESSAGE =
  'Esta senha é fácil de adivinhar. Evite palavras comuns, sequências, anos e o seu nome ou e-mail.';

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

export function validateEmail(email: unknown): asserts email is string {
  if (
    typeof email !== 'string' ||
    !email.trim() ||
    email.trim().length > 255 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
  ) {
    throw new AuthServiceError('Informe um e-mail válido.', 400);
  }
}

function validatePassword(password: string): void {
  if (
    typeof password !== 'string' ||
    password.length < 8 ||
    Buffer.byteLength(password, 'utf8') > 72
  ) {
    throw new AuthServiceError('A senha deve ter pelo menos 8 caracteres e no máximo 72 bytes.', 400);
  }
}

/**
 * Rules for a password the user is choosing now (change / reset). Login keeps
 * the basic length check so accounts with older, simpler passwords can still sign in.
 */
export function validateNewPasswordStrength(password: string, personal: string[] = []): void {
  validatePassword(password);
  const missing: string[] = [];
  if (!/[A-Z]/.test(password)) missing.push('uma letra maiúscula');
  if (!/[a-z]/.test(password)) missing.push('uma letra minúscula');
  if (!/[0-9]/.test(password)) missing.push('um número');
  if (!/[^A-Za-z0-9]/.test(password)) missing.push('um caractere especial');
  if (missing.length > 0) {
    throw new AuthServiceError(`A senha precisa ter pelo menos ${missing.join(', ')}.`, 400);
  }
  if (isObviousPassword(password, personal)) {
    throw new AuthServiceError(OBVIOUS_PASSWORD_MESSAGE, 400);
  }
}

function validateEmailAndPassword(email: string, password: string): void {
  validateEmail(email);
  validatePassword(password);
}

/** Account that logs in with this e-mail, whatever the method. */
export async function findLoginAccount(email: string): Promise<User | undefined> {
  const [user] = await db
    .select()
    .from(users)
    .where(and(sql`lower(${users.email}) = ${email}`, canLogIn))
    .limit(1);
  return user;
}

/** Account type and plan of a sign-up, checked before anything is written. */
export async function resolveSignupPlan({ accountType, planSlug }: SignupOptions) {
  let normalizedAccountType: AccountType = accountType === 'company' ? 'company' : 'personal';

  if (accountType !== undefined && accountType !== 'personal' && accountType !== 'company') {
    throw new AuthServiceError('Tipo de conta inválido. Escolha "personal" ou "company".', 400);
  }

  let validatedPlanSlug: string | undefined;
  if (planSlug !== undefined && planSlug !== '') {
    if (typeof planSlug !== 'string' || planSlug === 'company_enterprise') {
      throw new AuthServiceError('Plano inválido para auto-cadastro.', 400);
    }
    const chosenPlan = await planService.getPlanBySlug(planSlug);
    validatedPlanSlug = chosenPlan.slug;
    normalizedAccountType = chosenPlan.segment === 'company' ? 'company' : 'personal';
  }
  return { accountType: normalizedAccountType, planSlug: validatedPlanSlug };
}

/** Creates the account with its workspace. The e-mail and the login method were already checked. */
export async function createAccount(
  data: Pick<User, 'email' | 'name'> & Partial<Pick<User, 'passwordHash' | 'googleId' | 'googleEmail'>>,
  plan: Awaited<ReturnType<typeof resolveSignupPlan>>,
  companyName?: string
): Promise<User> {
  // Super admin rights come from the e-mail alone, so these accounts are only created by the server
  // (SUPER_ADMIN_PASSWORD)
  if (isSuperAdminEmail(data.email)) {
    throw new AuthServiceError('Não é possível criar uma conta com este e-mail.', 403);
  }
  try {
    const [user] = await db
      .insert(users)
      .values({ ...data, accountType: plan.accountType })
      .returning();

    await planService.provisionWorkspaceForUser(user.id, user.name, plan.accountType, companyName, plan.planSlug);
    const [freshUser] = await db.select().from(users).where(eq(users.id, user.id)).limit(1);
    return freshUser ?? user;
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AuthServiceError('Já existe uma conta com este e-mail.', 409);
    }
    throw error;
  }
}

export async function registerWithPassword({ name, email, password, companyName, ...options }: PasswordRegistration): Promise<User> {
  const normalizedEmail = typeof email === 'string' ? normalizeEmail(email) : '';
  const normalizedName = typeof name === 'string' ? name.trim() : '';
  const plan = await resolveSignupPlan(options);

  validateEmail(normalizedEmail);
  validateNewPasswordStrength(password, [normalizedName, normalizedEmail]);
  if (normalizedName.length < 2 || normalizedName.length > 255) {
    throw new AuthServiceError('Informe um nome entre 2 e 255 caracteres.', 400);
  }

  if (await findLoginAccount(normalizedEmail)) {
    throw new AuthServiceError('Este e-mail já possui uma conta. Entre com o método usado no cadastro.', 409);
  }

  const passwordHash = await bcrypt.hash(password, 12);
  return createAccount({ email: normalizedEmail, name: normalizedName, passwordHash }, plan, companyName);
}

export async function loginWithPassword(email: string, password: string): Promise<User> {
  const normalizedEmail = typeof email === 'string' ? normalizeEmail(email) : '';
  validateEmailAndPassword(normalizedEmail, password);

  const [user] = await db
    .select()
    .from(users)
    .where(and(sql`lower(${users.email}) = ${normalizedEmail}`, sql`${users.passwordHash} IS NOT NULL`))
    .limit(1);

  // Always compares, so the response time does not tell whether the e-mail has an account
  const isPasswordValid = await bcrypt.compare(password, user?.passwordHash ?? UNUSABLE_PASSWORD_HASH);
  if (!user?.passwordHash || !isPasswordValid) {
    throw new AuthServiceError('E-mail ou senha inválidos.', 401);
  }

  // Checked only after the password, so a wrong guess never reveals that the account exists
  if (!user.isActive) {
    throw new AuthServiceError('Esta conta foi desativada. Fale com o administrador da plataforma.', 403);
  }

  return user;
}

export async function updateProfile(userId: number, name: string): Promise<User> {
  const normalizedName = typeof name === 'string' ? name.trim() : '';
  if (normalizedName.length < 2 || normalizedName.length > 255) {
    throw new AuthServiceError('Informe um nome entre 2 e 255 caracteres.', 400);
  }

  const [user] = await db
    .update(users)
    .set({ name: normalizedName, updatedAt: new Date() })
    .where(eq(users.id, userId))
    .returning();

  if (!user) throw new AuthServiceError('Usuário não encontrado.', 404);
  return user;
}

export async function changePassword(
  userId: number,
  currentPassword: string,
  newPassword: string
): Promise<User> {
  if (typeof currentPassword !== 'string' || !currentPassword) {
    throw new AuthServiceError('Informe sua senha atual.', 400);
  }
  validateNewPasswordStrength(newPassword);

  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) throw new AuthServiceError('Usuário não encontrado.', 404);
  if (!user.passwordHash || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
    throw new AuthServiceError('A senha atual está incorreta.', 400);
  }
  validateNewPasswordStrength(newPassword, [user.name, user.email]);
  if (await bcrypt.compare(newPassword, user.passwordHash)) {
    throw new AuthServiceError('A nova senha deve ser diferente da senha atual.', 400);
  }

  const passwordHash = await bcrypt.hash(newPassword, 12);
  // New session version: every other device logged in with the old password is signed out
  const [updatedUser] = await db
    .update(users)
    .set({ passwordHash, tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: new Date() })
    .where(eq(users.id, userId))
    .returning();
  if (!updatedUser) throw new AuthServiceError('Usuário não encontrado.', 404);
  forgetTokenVersion(userId);
  return updatedUser;
}

export async function updateAvatar(userId: number, image: Buffer): Promise<User> {
  let processedBuffer: Buffer;
  try {
    processedBuffer = await sharp(image, { limitInputPixels: 40_000_000 })
      .rotate()
      .resize(512, 512, { fit: 'cover', position: 'attention' })
      .webp({ quality: 82 })
      .toBuffer();
  } catch (err) {
    logger.error('Não foi possível processar a imagem enviada para o avatar:', err);
    throw new AuthServiceError('Não foi possível processar a imagem enviada.', 400);
  }

  // The image is served with a 1-day public cache, so the URL changes on every upload;
  // otherwise browsers keep showing the previous avatar
  const avatarUrl = `/api/users/${userId}/avatar?v=${Date.now()}`;
  const [user] = await db
    .update(users)
    .set({
      avatarUrl,
      avatarData: processedBuffer,
      avatarMimeType: 'image/webp',
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId))
    .returning();

  if (!user) throw new AuthServiceError('Usuário não encontrado.', 404);

  return user;
}

export async function getUserAvatar(userId: number): Promise<{ data: Buffer; mimeType: string } | null> {
  const [user] = await db
    .select({
      avatarData: users.avatarData,
      avatarMimeType: users.avatarMimeType,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!user || !user.avatarData) {
    return null;
  }

  return {
    data: user.avatarData,
    mimeType: user.avatarMimeType || 'image/webp',
  };
}

/**
 * Generates an application JWT for session management. `mfa`: the session passed the second step.
 */
export function generateJWT(user: User | AuthUser, { mfa = false } = {}): string {
  const payload: AuthUser = {
    id: user.id,
    email: user.email,
    name: user.name,
    role: effectiveRole((user as any).role, user.email),
    avatarUrl: user.avatarUrl,
    tv: (user as any).tokenVersion ?? (user as any).tv ?? 0,
    ...(mfa && { mfa: true }),
  };

  return jwt.sign(payload, env.JWT_SECRET, {
    expiresIn: '7d',
  });
}

/**
 * Verifies an application JWT and returns the user payload.
 */
export function verifyJWT(token: string): AuthUser {
  try {
    return jwt.verify(token, env.JWT_SECRET) as AuthUser;
  } catch (error) {
    throw new Error('Token JWT inválido ou expirado.');
  }
}

/**
 * Requests a password reset: generates a secure token, stores it hashed, sends email.
 * Always returns void to prevent email enumeration.
 */
export async function requestPasswordReset(email: string): Promise<void> {
  validateEmail(email);
  const normalizedEmail = normalizeEmail(email);

  // Also for accounts that only use Google: this is how they get a password
  const user = await findLoginAccount(normalizedEmail);

  // Always succeed silently (anti-enumeration)
  if (!user) return;

  // Invalidate any previous tokens for this user
  await db
    .delete(passwordResetTokens)
    .where(eq(passwordResetTokens.userId, user.id));

  // Generate a 48-byte secure random token
  const rawToken = randomBytes(48).toString('hex');
  const tokenHash = await bcrypt.hash(rawToken, 10);
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

  await db.insert(passwordResetTokens).values({
    userId: user.id,
    tokenHash,
    expiresAt,
  });

  const resetUrl = `${env.FRONTEND_URL}/redefinir-senha?token=${rawToken}&email=${encodeURIComponent(user.email)}`;

  // Send email
  try {
    await deliveryService.sendMail({
      to: user.email,
      subject: 'Redefinição de Senha — FotoQREventos',
      html: generatePasswordResetEmailHtml(user.name, resetUrl),
    });
  } catch (err) {
    logger.error('Falha ao enviar e-mail de recuperação de senha:', err);
    throw new AuthServiceError(
      'Não foi possível enviar o e-mail de recuperação. Verifique a configuração de e-mail (BREVO_API_KEY ou SMTP) no servidor.',
      500
    );
  }
}

function generatePasswordResetEmailHtml(name: string, resetUrl: string): string {
  return `
    <!DOCTYPE html>
    <html>
    <head><meta charset="utf-8"><title>Redefinição de Senha — FotoQREventos</title></head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background-color: #f1f5f9; margin: 0; padding: 24px; color: #1e293b;">
      <table align="center" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 560px; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.1);">
        <tr>
          <td style="background: linear-gradient(135deg, #4f46e5, #10b981); padding: 32px 24px; text-align: center;">
            <h1 style="color: #ffffff; margin: 0; font-size: 22px; font-weight: 700;">🔐 Redefinição de Senha</h1>
            <p style="color: #c7d2fe; margin: 8px 0 0 0; font-size: 14px;">FotoQREventos</p>
          </td>
        </tr>
        <tr>
          <td style="padding: 32px 24px;">
            <p style="font-size: 16px; margin: 0 0 12px;">Olá, <strong>${escapeHtml(name)}</strong>!</p>
            <p style="font-size: 15px; color: #475569; line-height: 1.6; margin: 0 0 24px;">
              Recebemos uma solicitação para redefinir a senha da sua conta no FotoQREventos.<br>
              Clique no botão abaixo para criar uma nova senha:
            </p>
            <div style="text-align: center; margin: 28px 0;">
              <a href="${resetUrl}" target="_blank" style="background-color: #4f46e5; color: #ffffff; padding: 14px 32px; border-radius: 8px; text-decoration: none; font-weight: 700; font-size: 15px; display: inline-block;">
                Redefinir minha senha
              </a>
            </div>
            <div style="background: #fef3c7; border-left: 4px solid #f59e0b; padding: 14px 16px; border-radius: 6px; margin: 20px 0;">
              <p style="margin: 0; font-size: 13px; color: #92400e;">
                ⏱ Este link expira em <strong>1 hora</strong>.<br>
                Se você não solicitou a redefinição, ignore este e-mail com segurança.
              </p>
            </div>
            <p style="font-size: 12px; color: #94a3b8; margin: 20px 0 0;">
              Ou copie e cole este link no seu navegador:<br>
              <span style="word-break: break-all; color: #4f46e5;">${resetUrl}</span>
            </p>
          </td>
        </tr>
        <tr>
          <td style="background-color: #f8fafc; padding: 16px 24px; text-align: center; border-top: 1px solid #e2e8f0;">
            <p style="font-size: 12px; color: #94a3b8; margin: 0;">
              Enviado com segurança pela plataforma <strong>FotoQREventos</strong>.
            </p>
          </td>
        </tr>
      </table>
    </body>
    </html>
  `;
}

/**
 * Validates the reset token and sets a new password.
 */
export async function resetPasswordWithToken(
  email: string,
  rawToken: string,
  newPassword: string
): Promise<void> {
  validateEmail(email);
  validateNewPasswordStrength(newPassword, [email]);
  if (typeof rawToken !== 'string' || !/^[0-9a-f]{96}$/i.test(rawToken.trim())) {
    throw new AuthServiceError('Token inválido ou expirado.', 400);
  }
  rawToken = rawToken.trim();
  const normalizedEmail = normalizeEmail(email);

  const user = await findLoginAccount(normalizedEmail);

  if (!user) {
    throw new AuthServiceError('Token inválido ou expirado.', 400);
  }

  // Find valid, unused token
  const [tokenRecord] = await db
    .select()
    .from(passwordResetTokens)
    .where(
      and(
        eq(passwordResetTokens.userId, user.id),
        gt(passwordResetTokens.expiresAt, new Date()),
        sql`${passwordResetTokens.usedAt} IS NULL`
      )
    )
    .limit(1);

  if (!tokenRecord) {
    throw new AuthServiceError('Token inválido ou expirado.', 400);
  }

  // Compare the raw token against the stored hash
  const isValid = await bcrypt.compare(rawToken, tokenRecord.tokenHash);
  if (!isValid) {
    throw new AuthServiceError('Token inválido ou expirado.', 400);
  }

  // Mark token as used
  await db
    .update(passwordResetTokens)
    .set({ usedAt: new Date() })
    .where(eq(passwordResetTokens.id, tokenRecord.id));

  // Set new password
  const passwordHash = await bcrypt.hash(newPassword, 12);
  // New session version: whoever was using the old password (or a stolen session) is signed out.
  // A Google account with another e-mail is unlinked too: the link in the e-mail only proves who owns
  // the account's own address, and whoever got in before could have left theirs linked
  const isSameEmail = sql`${users.googleEmail} = lower(${users.email})`;
  await db
    .update(users)
    .set({
      passwordHash,
      googleId: sql`CASE WHEN ${isSameEmail} THEN ${users.googleId} END`,
      googleEmail: sql`CASE WHEN ${isSameEmail} THEN ${users.googleEmail} END`,
      tokenVersion: sql`${users.tokenVersion} + 1`,
      updatedAt: new Date(),
    })
    .where(eq(users.id, user.id));
  forgetTokenVersion(user.id);

  // Invalidate remaining tokens
  await db
    .delete(passwordResetTokens)
    .where(eq(passwordResetTokens.userId, user.id));
}

import { and, eq, sql } from 'drizzle-orm';
import { db } from '../config/database.js';
import { organizations, organizationMembers, users, OrganizationMemberRole } from '../models/schema.js';
import { planService, PlanServiceError } from './plan.service.js';
import { normalizeEmail, validateEmail } from './auth.service.js';

export interface OrganizationMemberItem {
  id: number;
  userId: number;
  name: string;
  email: string;
  role: OrganizationMemberRole;
  createdAt: Date;
}

export const organizationService = {
  async listMembers(actorUserId: number): Promise<{
    organizationId: number;
    maxMembers: number | null;
    members: OrganizationMemberItem[];
  }> {
    const ctx = await planService.getAccountContextForUser(actorUserId);

    const rows = await db
      .select({
        id: organizationMembers.id,
        userId: users.id,
        name: users.name,
        email: users.email,
        role: organizationMembers.role,
        createdAt: organizationMembers.createdAt,
      })
      .from(organizationMembers)
      .innerJoin(users, eq(organizationMembers.userId, users.id))
      .where(eq(organizationMembers.organizationId, ctx.organization.id));

    return {
      organizationId: ctx.organization.id,
      maxMembers: ctx.plan.maxMembers,
      members: rows.map((r) => ({
        ...r,
        role: r.role as OrganizationMemberRole,
      })),
    };
  },

  async addMember(
    actorUserId: number,
    emailInput: string,
    roleInput: 'admin' | 'operator' = 'operator'
  ): Promise<OrganizationMemberItem> {
    const ctx = await planService.getAccountContextForUser(actorUserId);

    if (ctx.organization.type !== 'company') {
      throw new PlanServiceError(
        'Contas pessoais não suportam membros de equipe. Converta sua conta para Empresa de Eventos.',
        403,
        'FEATURE_NOT_IN_PLAN'
      );
    }

    if (ctx.organization.memberRole !== 'owner' && ctx.organization.memberRole !== 'admin') {
      throw new PlanServiceError('Apenas proprietários e administradores podem adicionar membros.', 403, 'FORBIDDEN');
    }

    const role: 'admin' | 'operator' = roleInput === 'admin' ? 'admin' : 'operator';
    const email = typeof emailInput === 'string' ? normalizeEmail(emailInput) : '';
    validateEmail(email);

    const maxMembers = ctx.plan.maxMembers;
    if (maxMembers !== null) {
      const [{ count }] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(organizationMembers)
        .where(eq(organizationMembers.organizationId, ctx.organization.id));

      if (count >= maxMembers) {
        throw new PlanServiceError(
          `Seu plano (${ctx.plan.name}) permite até ${maxMembers} membro(s) na equipe. Faça upgrade para adicionar mais.`,
          403,
          'MEMBER_LIMIT_EXCEEDED'
        );
      }
    }

    const [targetUser] = await db
      .select({ id: users.id, name: users.name, email: users.email, isActive: users.isActive })
      .from(users)
      .where(sql`lower(${users.email}) = ${email}`)
      .limit(1);

    if (!targetUser) {
      throw new PlanServiceError(
        'Nenhuma conta encontrada com este e-mail. Peça para o colaborador criar uma conta primeiro.',
        404,
        'USER_NOT_FOUND'
      );
    }

    if (!targetUser.isActive) {
      throw new PlanServiceError('Esta conta está desativada.', 400, 'USER_INACTIVE');
    }

    const [existing] = await db
      .select({ id: organizationMembers.id })
      .from(organizationMembers)
      .where(
        and(
          eq(organizationMembers.organizationId, ctx.organization.id),
          eq(organizationMembers.userId, targetUser.id)
        )
      )
      .limit(1);

    if (existing) {
      throw new PlanServiceError('Este usuário já faz parte da equipe.', 409, 'ALREADY_MEMBER');
    }

    const [inserted] = await db
      .insert(organizationMembers)
      .values({
        organizationId: ctx.organization.id,
        userId: targetUser.id,
        role,
      })
      .returning();

    // Link user's defaultOrganizationId if they didn't have events of their own yet
    await db
      .update(users)
      .set({ defaultOrganizationId: ctx.organization.id, accountType: 'company' })
      .where(and(eq(users.id, targetUser.id), sql`${users.defaultOrganizationId} IS NULL`));

    return {
      id: inserted.id,
      userId: targetUser.id,
      name: targetUser.name,
      email: targetUser.email,
      role,
      createdAt: inserted.createdAt,
    };
  },

  async removeMember(actorUserId: number, memberId: number): Promise<void> {
    const ctx = await planService.getAccountContextForUser(actorUserId);
    if (ctx.organization.memberRole !== 'owner' && ctx.organization.memberRole !== 'admin') {
      throw new PlanServiceError('Sem permissão para remover membros da equipe.', 403, 'FORBIDDEN');
    }

    const [member] = await db
      .select()
      .from(organizationMembers)
      .where(
        and(
          eq(organizationMembers.id, memberId),
          eq(organizationMembers.organizationId, ctx.organization.id)
        )
      )
      .limit(1);

    if (!member) {
      throw new PlanServiceError('Membro não encontrado.', 404, 'MEMBER_NOT_FOUND');
    }
    if (member.role === 'owner') {
      throw new PlanServiceError('O proprietário da organização não pode ser removido.', 400, 'CANNOT_REMOVE_OWNER');
    }

    await db.delete(organizationMembers).where(eq(organizationMembers.id, member.id));
  },

  async updateCompanyProfile(actorUserId: number, name: string, document?: string): Promise<void> {
    const ctx = await planService.getAccountContextForUser(actorUserId);
    if (ctx.organization.memberRole !== 'owner') {
      throw new PlanServiceError('Apenas o proprietário pode atualizar os dados da empresa.', 403, 'FORBIDDEN');
    }
    if (document !== undefined && document !== null && typeof document !== 'string') {
      throw new PlanServiceError('Informe um CPF/CNPJ válido.', 400);
    }
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (cleanName.length < 2 || cleanName.length > 255) {
      throw new PlanServiceError('Informe um nome válido (2 a 255 caracteres).', 400);
    }

    await db
      .update(organizations)
      .set({
        name: cleanName,
        ...(document !== undefined && { document: document ? document.trim().slice(0, 32) : null }),
        updatedAt: new Date(),
      })
      .where(eq(organizations.id, ctx.organization.id));
  },
};

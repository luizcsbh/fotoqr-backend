import { sql, eq } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { db } from './database.js';
import { env } from './env.js';
import { users } from '../models/schema.js';
import { logger } from '../utils/logger.js';
import { planService } from '../services/plan.service.js';
import { quotaService } from '../services/quota.service.js';
import { isSuperAdminEmail } from '../middleware/rbac.js';
import { widenEncryptedColumns } from '../services/dataEncryption.service.js';

/**
 * Idempotently ensures the Super Admin accounts configured in .env exist with super_admin role
 * and up-to-date credentials.
 */
export async function ensureSuperAdmin(): Promise<void> {
  const rawAdminEmails = env.SUPER_ADMIN_EMAIL || '';
  const adminPassword = env.SUPER_ADMIN_PASSWORD;

  const emails = rawAdminEmails
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.length > 0);

  // Only SUPER_ADMIN_EMAIL accounts are super admins: any other account left with a super/platform
  // admin role (e.g. an e-mail removed from the list) goes back to a regular user, and its open
  // sessions end so the change takes effect right away
  try {
    const notConfigured = emails.length
      ? sql`lower(${users.email}) NOT IN (${sql.join(emails.map((e) => sql`${e}`), sql`, `)})`
      : sql`true`;
    const demoted = await db
      .update(users)
      .set({ role: 'user', tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: new Date() })
      .where(sql`${users.role} IN ('super_admin', 'platform_admin') AND ${notConfigured}`)
      .returning({ id: users.id });
    if (demoted.length > 0) {
      logger.warn(
        `${demoted.length} conta(s) fora do SUPER_ADMIN_EMAIL deixaram de ser super admin (IDs: ${demoted.map((u) => u.id).join(', ')})`
      );
    }
  } catch (err) {
    logger.error('Falha ao rebaixar contas super admin fora do SUPER_ADMIN_EMAIL:', err);
  }

  if (emails.length === 0) {
    return;
  }

  for (const adminEmail of emails) {
    try {
      const [existing] = await db
        .select({ id: users.id, role: users.role, passwordHash: users.passwordHash })
        .from(users)
        .where(sql`lower(${users.email}) = ${adminEmail}`)
        .limit(1);

      if (!existing) {
        if (adminPassword) {
          const passwordHash = await bcrypt.hash(adminPassword, 12);
          await db.insert(users).values({
            email: adminEmail,
            name: adminEmail.split('@')[0] || 'Super Admin',
            passwordHash,
            role: 'super_admin',
          });
          logger.info(`Super Admin criado com sucesso: ${adminEmail}`);
        }
      } else {
        const passwordMatches = adminPassword && existing.passwordHash
          ? await bcrypt.compare(adminPassword, existing.passwordHash)
          : false;

        const updates: Record<string, any> = {};
        if (existing.role !== 'super_admin' && existing.role !== 'platform_admin') {
          updates.role = 'super_admin';
        }
        // Sync password for primary admin if provided and different
        if (adminPassword && !passwordMatches && adminEmail === emails[0]) {
          updates.passwordHash = await bcrypt.hash(adminPassword, 12);
          updates.tokenVersion = sql`${users.tokenVersion} + 1`;
        }

        if (Object.keys(updates).length > 0) {
          updates.updatedAt = new Date();
          await db.update(users).set(updates).where(eq(users.id, existing.id));
          logger.info(`Super Admin atualizado com sucesso (${adminEmail}, role=super_admin)`);
        }
      }
    } catch (err) {
      logger.error(`Falha ao provisionar Super Admin (${adminEmail}):`, err);
    }
  }
}

/**
 * Idempotent schema changes applied at startup, so a deploy never runs code that reads a column the
 * database does not have yet (migrations in this project are run by hand).
 */
export async function ensureSchema(): Promise<void> {
  try {
    // Google sign-in (see migration 0026). First of all: every query on users names these columns
    await db.execute(sql.raw(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id VARCHAR(255);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS google_email VARCHAR(255);
    `));
    await db.execute(sql.raw(`
      CREATE UNIQUE INDEX IF NOT EXISTS users_google_id_unique_idx ON users (google_id);
      CREATE UNIQUE INDEX IF NOT EXISTS users_login_email_unique_idx
        ON users (lower(email)) WHERE password_hash IS NOT NULL OR google_id IS NOT NULL;
    `));
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema na inicialização (login com Google):', err);
  }

  try {
    // User management and platform audit trail. Runs before ensureSuperAdmin, which inserts users
    // (an insert names every column of the table, is_active included).
    await db.execute(sql.raw(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;
      CREATE TABLE IF NOT EXISTS audit_logs (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        actor_email varchar(255),
        actor_name varchar(255),
        action varchar(100) NOT NULL,
        entity_type varchar(100) NOT NULL,
        entity_id INTEGER,
        event_id INTEGER,
        event_title varchar(255),
        description text,
        metadata jsonb,
        ip_address varchar(45),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx ON audit_logs(created_at);
      CREATE INDEX IF NOT EXISTS audit_logs_action_idx ON audit_logs(action);
      CREATE INDEX IF NOT EXISTS audit_logs_user_id_idx ON audit_logs(user_id);
      CREATE INDEX IF NOT EXISTS audit_logs_event_id_idx ON audit_logs(event_id);
    `));
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema na inicialização (auditoria e gestão de usuários):', err);
  }

  try {
    await db.execute(sql.raw(`
      CREATE TABLE IF NOT EXISTS notifications (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
        type varchar(50) NOT NULL,
        level varchar(20) NOT NULL,
        title varchar(255) NOT NULL,
        message text NOT NULL,
        metadata jsonb,
        read_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS notifications_user_created_idx ON notifications(user_id, created_at);
      CREATE INDEX IF NOT EXISTS notifications_user_read_idx ON notifications(user_id, read_at);

      CREATE TABLE IF NOT EXISTS event_retention_alerts (
        id SERIAL PRIMARY KEY,
        event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        level varchar(20) NOT NULL,
        deletion_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS event_retention_alert_event_level_idx
        ON event_retention_alerts(event_id, level);
    `));
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema na inicialização (notificações de retenção):', err);
  }

  await ensureSuperAdmin();
  try {
    await db.execute(sql.raw('ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0'));
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema na inicialização (token_version):', err);
  }

  try {
    await db.execute(sql.raw(`
      CREATE TABLE IF NOT EXISTS event_djs (
        id SERIAL PRIMARY KEY,
        event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS event_djs_event_id_idx ON event_djs(event_id);
      CREATE INDEX IF NOT EXISTS event_djs_user_id_idx ON event_djs(user_id);
      CREATE UNIQUE INDEX IF NOT EXISTS event_djs_event_user_idx ON event_djs(event_id, user_id);
    `));
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema na inicialização (event_djs):', err);
  }

  try {
    // Exclusive access links for DJs and readers (see migration 0012)
    await db.execute(sql.raw(`
      ALTER TABLE event_djs ADD COLUMN IF NOT EXISTS access_nonce varchar(64);
      ALTER TABLE event_readers ADD COLUMN IF NOT EXISTS access_nonce varchar(64);
    `));
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema na inicialização (access_nonce):', err);
  }

  try {
    // Ready-made invitation design (see migration 0013)
    await db.execute(sql.raw('ALTER TABLE events ADD COLUMN IF NOT EXISTS invitation_template varchar(50)'));
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema na inicialização (invitation_template):', err);
  }

  try {
    // Guest message wall (see migration 0014)
    await db.execute(sql.raw(`
      ALTER TABLE events ADD COLUMN IF NOT EXISTS enable_message_wall boolean NOT NULL DEFAULT false;
      CREATE TABLE IF NOT EXISTS event_messages (
        id SERIAL PRIMARY KEY,
        event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        guest_name varchar(80) NOT NULL,
        guest_phone varchar(20) NOT NULL,
        message text NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS event_messages_event_created_idx ON event_messages(event_id, created_at);
    `));
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema na inicialização (mural de recados):', err);
  }

  try {
    await db.execute(sql.raw(`
      ALTER TABLE event_invitations ADD COLUMN IF NOT EXISTS entry_code VARCHAR(8);
      CREATE UNIQUE INDEX IF NOT EXISTS event_invitations_entry_code_idx ON event_invitations(entry_code);
    `));
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema (código curto dos convites):', err);
  }

  try {
    await db.execute(sql.raw(`
      ALTER TABLE events
        ADD COLUMN IF NOT EXISTS satisfaction_survey_configured BOOLEAN NOT NULL DEFAULT false;

      CREATE TABLE IF NOT EXISTS event_survey_criteria (
        id SERIAL PRIMARY KEY,
        event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        title VARCHAR(100) NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS event_survey_criteria_event_idx ON event_survey_criteria(event_id);
      CREATE UNIQUE INDEX IF NOT EXISTS event_survey_criteria_event_title_idx
        ON event_survey_criteria(event_id, lower(title));

      CREATE TABLE IF NOT EXISTS event_survey_links (
        id SERIAL PRIMARY KEY,
        event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        invitation_id INTEGER NOT NULL REFERENCES event_invitations(id) ON DELETE CASCADE,
        guest_id INTEGER NOT NULL REFERENCES event_guests(id) ON DELETE CASCADE,
        token_hash VARCHAR(64) NOT NULL,
        scheduled_at TIMESTAMPTZ NOT NULL,
        sent_at TIMESTAMPTZ,
        eligibility_override BOOLEAN NOT NULL DEFAULT false,
        submitted_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE event_survey_links
        ADD COLUMN IF NOT EXISTS eligibility_override BOOLEAN NOT NULL DEFAULT false;
      CREATE UNIQUE INDEX IF NOT EXISTS event_survey_links_invitation_idx ON event_survey_links(invitation_id);
      CREATE UNIQUE INDEX IF NOT EXISTS event_survey_links_token_idx ON event_survey_links(token_hash);
      CREATE INDEX IF NOT EXISTS event_survey_links_event_idx ON event_survey_links(event_id);
      CREATE INDEX IF NOT EXISTS event_survey_links_scheduled_idx ON event_survey_links(scheduled_at, sent_at);

      CREATE TABLE IF NOT EXISTS event_survey_deliveries (
        id SERIAL PRIMARY KEY,
        survey_link_id INTEGER NOT NULL REFERENCES event_survey_links(id) ON DELETE CASCADE,
        channel VARCHAR(20) NOT NULL,
        destination VARCHAR(255) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        sent_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS event_survey_deliveries_link_channel_idx
        ON event_survey_deliveries(survey_link_id, channel);
      CREATE INDEX IF NOT EXISTS event_survey_deliveries_status_idx ON event_survey_deliveries(status);

      CREATE TABLE IF NOT EXISTS event_survey_responses (
        id SERIAL PRIMARY KEY,
        survey_link_id INTEGER NOT NULL REFERENCES event_survey_links(id) ON DELETE CASCADE,
        comment TEXT,
        submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS event_survey_responses_link_idx ON event_survey_responses(survey_link_id);

      CREATE TABLE IF NOT EXISTS event_survey_ratings (
        id SERIAL PRIMARY KEY,
        response_id INTEGER NOT NULL REFERENCES event_survey_responses(id) ON DELETE CASCADE,
        criterion_id INTEGER NOT NULL REFERENCES event_survey_criteria(id) ON DELETE CASCADE,
        rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
        comment TEXT
      );
      ALTER TABLE event_survey_ratings ADD COLUMN IF NOT EXISTS comment TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS event_survey_ratings_response_criterion_idx
        ON event_survey_ratings(response_id, criterion_id);
      CREATE INDEX IF NOT EXISTS event_survey_ratings_criterion_idx ON event_survey_ratings(criterion_id);
    `));
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema (pesquisas de satisfação):', err);
  }

  try {
    // User segmentation (personal vs company), organizations, plans, and storage/AI quotas
    await db.execute(sql.raw(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS account_type varchar(20) NOT NULL DEFAULT 'personal';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS default_organization_id INTEGER;

      CREATE TABLE IF NOT EXISTS plans (
        id SERIAL PRIMARY KEY,
        slug varchar(50) NOT NULL UNIQUE,
        name varchar(120) NOT NULL,
        description text,
        segment varchar(20) NOT NULL,
        price_cents INTEGER NOT NULL DEFAULT 0,
        billing_interval varchar(20) NOT NULL DEFAULT 'monthly',
        storage_limit_bytes BIGINT NOT NULL,
        ai_credits_monthly INTEGER NOT NULL DEFAULT 0,
        max_active_events INTEGER,
        max_members INTEGER DEFAULT 1,
        retention_days INTEGER,
        features jsonb NOT NULL,
        is_active boolean NOT NULL DEFAULT true,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS organizations (
        id SERIAL PRIMARY KEY,
        name varchar(255) NOT NULL,
        slug varchar(120) NOT NULL UNIQUE,
        type varchar(20) NOT NULL DEFAULT 'personal',
        owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        document varchar(32),
        logo_url text,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS organizations_owner_user_id_idx ON organizations(owner_user_id);
      CREATE INDEX IF NOT EXISTS organizations_type_idx ON organizations(type);

      CREATE TABLE IF NOT EXISTS event_metric_archives (
        id SERIAL PRIMARY KEY,
        organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        source_event_id INTEGER NOT NULL UNIQUE,
        event_title varchar(255) NOT NULL,
        event_date TIMESTAMPTZ,
        category varchar(100),
        metrics jsonb NOT NULL,
        archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS event_metric_archives_org_archived_idx
        ON event_metric_archives(organization_id, archived_at);

      CREATE TABLE IF NOT EXISTS organization_marketing_contacts (
        id SERIAL PRIMARY KEY,
        organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        name varchar(255) NOT NULL,
        email varchar(255) NOT NULL,
        email_normalized varchar(255) NOT NULL,
        marketing_consent boolean NOT NULL DEFAULT false,
        consent_updated_at TIMESTAMPTZ,
        source_event_id INTEGER,
        source_event_title varchar(255),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (organization_id, email_normalized)
      );
      CREATE INDEX IF NOT EXISTS organization_marketing_contacts_consent_idx
        ON organization_marketing_contacts(organization_id, marketing_consent);

      CREATE TABLE IF NOT EXISTS marketing_campaigns (
        id SERIAL PRIMARY KEY,
        organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        subject varchar(200) NOT NULL,
        body text NOT NULL,
        status varchar(20) NOT NULL DEFAULT 'sending',
        recipient_count INTEGER NOT NULL DEFAULT 0,
        sent_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS marketing_campaigns_org_created_idx
        ON marketing_campaigns(organization_id, created_at);

      CREATE TABLE IF NOT EXISTS marketing_campaign_deliveries (
        id SERIAL PRIMARY KEY,
        campaign_id INTEGER NOT NULL REFERENCES marketing_campaigns(id) ON DELETE CASCADE,
        email_normalized varchar(255) NOT NULL,
        email varchar(255) NOT NULL,
        status varchar(20) NOT NULL DEFAULT 'pending',
        error_message text,
        sent_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (campaign_id, email_normalized)
      );
      CREATE INDEX IF NOT EXISTS marketing_campaign_deliveries_campaign_status_idx
        ON marketing_campaign_deliveries(campaign_id, status);

      CREATE TABLE IF NOT EXISTS organization_members (
        id SERIAL PRIMARY KEY,
        organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role varchar(30) NOT NULL DEFAULT 'owner',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS org_members_org_user_idx ON organization_members(organization_id, user_id);
      CREATE INDEX IF NOT EXISTS org_members_user_id_idx ON organization_members(user_id);

      CREATE TABLE IF NOT EXISTS subscriptions (
        id SERIAL PRIMARY KEY,
        organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        plan_id INTEGER NOT NULL REFERENCES plans(id),
        status varchar(30) NOT NULL DEFAULT 'active',
        current_period_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        current_period_end TIMESTAMPTZ,
        extra_storage_bytes BIGINT NOT NULL DEFAULT 0,
        extra_ai_credits INTEGER NOT NULL DEFAULT 0,
        external_customer_id varchar(255),
        external_subscription_id varchar(255),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_org_unique_idx ON subscriptions(organization_id);
      CREATE INDEX IF NOT EXISTS subscriptions_plan_id_idx ON subscriptions(plan_id);
      -- Cancellation by the customer (see migration 0025)
      ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS canceled_at TIMESTAMPTZ;
      ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancel_reason VARCHAR(500);

      CREATE TABLE IF NOT EXISTS organization_usage (
        organization_id INTEGER PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
        storage_bytes_used BIGINT NOT NULL DEFAULT 0,
        active_events_count INTEGER NOT NULL DEFAULT 0,
        ai_period_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ai_credits_used INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      ALTER TABLE events ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS storage_bytes_used BIGINT NOT NULL DEFAULT 0;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS location_maps_url text;
      CREATE INDEX IF NOT EXISTS events_organization_id_idx ON events(organization_id);

      ALTER TABLE photos ADD COLUMN IF NOT EXISTS thumbnail_size INTEGER NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS ai_usage_logs (
        id SERIAL PRIMARY KEY,
        organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
        photo_id INTEGER REFERENCES photos(id) ON DELETE SET NULL,
        provider varchar(50) NOT NULL DEFAULT 'sightengine',
        operation varchar(50) NOT NULL DEFAULT 'moderation',
        credits_charged INTEGER NOT NULL DEFAULT 1,
        outcome varchar(30) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS ai_usage_logs_org_created_idx ON ai_usage_logs(organization_id, created_at);
      CREATE INDEX IF NOT EXISTS ai_usage_logs_event_id_idx ON ai_usage_logs(event_id);
    `));

    await planService.seedPlans();

    // Backfill legacy users without an organization
    const unprovisioned = await db
      .select({ id: users.id, name: users.name, email: users.email, role: users.role })
      .from(users)
      .where(sql`${users.defaultOrganizationId} IS NULL`);

    for (const u of unprovisioned) {
      try {
        let accountType: 'personal' | 'company' = 'personal';
        let planSlug: string | undefined;

        if (isSuperAdminEmail(u.email) || u.role === 'super_admin' || u.role === 'platform_admin') {
          accountType = 'company';
          planSlug = 'company_enterprise';
        } else {
          // Preserve existing workflows for legacy users who already have guests/invitations/readers
          const res = await db.execute(sql`
            SELECT 1 FROM events ev
            WHERE ev.user_id = ${u.id}
              AND (
                EXISTS (SELECT 1 FROM event_guests g WHERE g.event_id = ev.id)
                OR EXISTS (SELECT 1 FROM event_invitations inv WHERE inv.event_id = ev.id)
                OR EXISTS (SELECT 1 FROM event_readers r WHERE r.event_id = ev.id)
              )
            LIMIT 1
          `);
          if (res.rows && res.rows.length > 0) {
            accountType = 'company';
            planSlug = 'company_pro';
          }
        }

        const orgId = await planService.provisionWorkspaceForUser(u.id, u.name, accountType, undefined, planSlug);
        await quotaService.recalculateUsage(orgId);
      } catch (err) {
        logger.error(`Falha ao migrar usuário ${u.id} para workspace/plano:`, err);
      }
    }
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema na inicialização (planos, organizações e quotas):', err);
  }

  try {
    // Payments of the plans (see migration 0023)
    await db.execute(sql.raw(`
      CREATE TABLE IF NOT EXISTS plan_payments (
        id SERIAL PRIMARY KEY,
        organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        gateway_id VARCHAR(100),
        plan_slug VARCHAR(50) NOT NULL,
        plan_name VARCHAR(120) NOT NULL,
        amount_cents INTEGER NOT NULL,
        method VARCHAR(20) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        failure_reason TEXT,
        payment_code TEXT,
        card_last4 VARCHAR(4),
        customer_name VARCHAR(255) NOT NULL,
        customer_document VARCHAR(14) NOT NULL,
        expires_at TIMESTAMPTZ,
        paid_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS plan_payments_org_idx ON plan_payments(organization_id);
      CREATE UNIQUE INDEX IF NOT EXISTS plan_payments_gateway_idx ON plan_payments(gateway_id);
      -- One open charge per account (see migration 0025)
      UPDATE plan_payments p SET status = 'canceled', updated_at = NOW()
        WHERE p.status = 'pending'
          AND EXISTS (SELECT 1 FROM plan_payments n WHERE n.organization_id = p.organization_id AND n.status = 'pending' AND n.id > p.id);
      CREATE UNIQUE INDEX IF NOT EXISTS plan_payments_one_pending_idx ON plan_payments(organization_id) WHERE status = 'pending';
    `));
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema na inicialização (pagamentos dos planos):', err);
  }

  try {
    // Two-step verification (see migration 0024)
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS user_two_factor (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        secret TEXT NOT NULL,
        enabled_at TIMESTAMPTZ,
        last_used_step INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS user_recovery_codes (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash VARCHAR(64) NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`
      CREATE INDEX IF NOT EXISTS user_recovery_codes_user_idx ON user_recovery_codes(user_id)
    `);
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema na inicialização (verificação em duas etapas):', err);
  }

  try {
    // PIN of suspicious logins (see migration 0027)
    await db.execute(sql.raw(`
      CREATE TABLE IF NOT EXISTS login_pins (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        pin_hash VARCHAR(64) NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        sends INTEGER NOT NULL DEFAULT 1,
        sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS login_pins_user_idx ON login_pins(user_id);
    `));
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema na inicialização (PIN de login):', err);
  }

  try {
    await widenEncryptedColumns();
  } catch (err) {
    logger.error('Falha ao aplicar ajustes de schema na inicialização (colunas criptografadas):', err);
  }
}

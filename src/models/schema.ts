import {
  pgTable,
  serial,
  text,
  varchar,
  integer,
  bigint,
  boolean,
  timestamp,
  pgEnum,
  index,
  uniqueIndex,
  customType,
  jsonb,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import type { QRCustomization } from '../utils/qrCustomization.js';
import { encryptedText, searchableEncryptedText } from '../utils/encryption.js';

export type AccountType = 'personal' | 'company';
export type OrganizationMemberRole = 'owner' | 'admin' | 'operator';

export interface PlanFeatures {
  invitations: boolean;
  checkin: boolean;
  whatsappDispatch: boolean;
  djPlaylist: boolean;
  messageWall: boolean;
  staffLinks: boolean;
  reports: boolean;
  satisfactionSurvey: boolean;
  aiModeration: boolean;
  manualPhotoReview: boolean;
  hideAds: boolean;
}

// Custom bytea column definition for binary storage in PostgreSQL
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
  toDriver(val: Buffer): Buffer {
    return val;
  },
  fromDriver(val: unknown): Buffer {
    return Buffer.isBuffer(val) ? val : Buffer.from(val as any);
  },
});

// Enums
export const storageModeEnum = pgEnum('storage_mode', ['fallback']);
export const storageProviderEnum = pgEnum('storage_provider', ['google_photos', 'supabase', 'local', 'database']);
export const uploadStatusEnum = pgEnum('upload_status', ['pending', 'success', 'failed']);
export const musicRequestStatusEnum = pgEnum('music_request_status', ['pending', 'approved', 'rejected', 'played']);
// Host review of guest photos: 'pending' photos stay hidden until the owner approves them
export const photoReviewStatusEnum = pgEnum('photo_review_status', ['approved', 'pending']);

// Users table
export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    email: varchar('email', { length: 255 }).notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    avatarUrl: text('avatar_url'),
    avatarData: bytea('avatar_data'),
    avatarMimeType: varchar('avatar_mime_type', { length: 50 }),
    passwordHash: text('password_hash'),
    // Linked Google account: its permanent id ("sub") and its e-mail, which may differ from the account's
    googleId: varchar('google_id', { length: 255 }),
    googleEmail: varchar('google_email', { length: 255 }),
    role: varchar('role', { length: 50 }).default('user').notNull(),
    accountType: varchar('account_type', { length: 20 }).default('personal').notNull(),
    defaultOrganizationId: integer('default_organization_id'),
    // Bumped on every password change/reset: login tokens carrying an older value stop working
    tokenVersion: integer('token_version').default(0).notNull(),
    // Deactivated by a super admin: login is refused and existing sessions stop working
    isActive: boolean('is_active').default(true).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('users_email_idx').on(table.email),
    uniqueIndex('users_password_email_unique_idx')
      .on(sql`lower(${table.email})`)
      .where(sql`${table.passwordHash} IS NOT NULL`),
    uniqueIndex('users_google_id_unique_idx').on(table.googleId),
    // One account per e-mail among those that can log in, with a password or with Google
    uniqueIndex('users_login_email_unique_idx')
      .on(sql`lower(${table.email})`)
      .where(sql`${table.passwordHash} IS NOT NULL OR ${table.googleId} IS NOT NULL`),
  ]
);

// Events table
export const events = pgTable(
  'events',
  {
    id: serial('id').primaryKey(),
    uuid: varchar('uuid', { length: 36 }).notNull().unique(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    organizationId: integer('organization_id').references(() => organizations.id, { onDelete: 'set null' }),
    title: varchar('title', { length: 255 }).notNull(),
    description: text('description'),
    category: varchar('category', { length: 100 }),
    startAt: timestamp('start_at', { withTimezone: true }),
    endAt: timestamp('end_at', { withTimezone: true }),
    location: text('location'),
    locationMapsUrl: text('location_maps_url'),
    capacity: integer('capacity'),
    coverImage: text('cover_image'),
    backgroundImage: text('background_image'),
    // Id of the ready-made invitation design picked in "Capa & Convite" (logo, background, colors)
    invitationTemplate: varchar('invitation_template', { length: 50 }),
    status: varchar('status', { length: 50 }).default('published').notNull(),
    maxEntriesPerInvitation: integer('max_entries_per_invitation').default(1).notNull(),
    eventDate: timestamp('event_date', { withTimezone: true }),
    startDate: timestamp('start_date', { withTimezone: true }),
    endDate: timestamp('end_date', { withTimezone: true }),
    storageMode: storageModeEnum('storage_mode').default('fallback').notNull(),
    isActive: boolean('is_active').default(true).notNull(),
    enableDjPlaylist: boolean('enable_dj_playlist').default(false).notNull(),
    requirePhotoApproval: boolean('require_photo_approval').default(false).notNull(),
    // Guests can leave messages on the event wall (shown on the Telão)
    enableMessageWall: boolean('enable_message_wall').default(false).notNull(),
    satisfactionSurveyConfigured: boolean('satisfaction_survey_configured').default(false).notNull(),
    // Owner's QR code / table card design (null until saved for the first time)
    qrCustomization: jsonb('qr_customization').$type<QRCustomization>(),
    photoCount: integer('photo_count').default(0).notNull(),
    storageBytesUsed: bigint('storage_bytes_used', { mode: 'number' }).default(0).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('events_uuid_idx').on(table.uuid),
    index('events_user_id_idx').on(table.userId),
    index('events_organization_id_idx').on(table.organizationId),
    index('events_is_active_idx').on(table.isActive),
  ]
);

// Photos table
export const photos = pgTable(
  'photos',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    originalFilename: varchar('original_filename', { length: 255 }).notNull(),
    storedFilename: varchar('stored_filename', { length: 255 }).notNull(),
    storagePath: text('storage_path').notNull(),
    storageProvider: storageProviderEnum('storage_provider').notNull(),
    mimeType: varchar('mime_type', { length: 100 }).notNull(),
    fileSize: integer('file_size').notNull(),
    thumbnailSize: integer('thumbnail_size').default(0).notNull(),
    fileHash: varchar('file_hash', { length: 64 }),
    fileData: bytea('file_data'),
    thumbnailData: bytea('thumbnail_data'),
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }).defaultNow().notNull(),
    uploadStatus: uploadStatusEnum('upload_status').default('pending').notNull(),
    reviewStatus: photoReviewStatusEnum('review_status').default('approved').notNull(),
    // Why automatic moderation sent the photo to manual review (null when it was not flagged)
    reviewReason: text('review_reason'),
    errorMessage: text('error_message'),
  },
  (table) => [
    index('photos_event_id_idx').on(table.eventId),
    index('photos_file_hash_idx').on(table.eventId, table.fileHash),
    index('photos_upload_status_idx').on(table.uploadStatus),
    index('photos_review_status_idx').on(table.eventId, table.reviewStatus),
  ]
);

// Music Requests table — DJ playlist where guests submit song requests
export const musicRequests = pgTable(
  'music_requests',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    // Spotify track ID for deduplication and rich metadata
    spotifyTrackId: varchar('spotify_track_id', { length: 64 }),
    title: varchar('title', { length: 255 }).notNull(),
    artist: varchar('artist', { length: 255 }).notNull(),
    albumName: varchar('album_name', { length: 255 }),
    albumArtUrl: text('album_art_url'),
    spotifyPreviewUrl: text('spotify_preview_url'),
    guestName: varchar('guest_name', { length: 100 }),
    status: musicRequestStatusEnum('status').default('pending').notNull(),
    position: integer('position').default(0).notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('music_requests_event_id_idx').on(table.eventId),
    index('music_requests_status_idx').on(table.status),
    uniqueIndex('music_requests_event_spotify_unique')
      .on(table.eventId, table.spotifyTrackId)
      .where(sql`${table.spotifyTrackId} IS NOT NULL`),
  ]
);

// Event Users (Collaborators / Co-organizers)
export const eventUsers = pgTable(
  'event_users',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: varchar('role', { length: 50 }).default('admin').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('event_users_event_id_idx').on(table.eventId),
    index('event_users_user_id_idx').on(table.userId),
    uniqueIndex('event_users_event_user_idx').on(table.eventId, table.userId),
  ]
);

// Event Guests
export const eventGuests = pgTable(
  'event_guests',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 255 }).notNull(),
    email: varchar('email', { length: 255 }),
    phone: varchar('phone', { length: 50 }),
    category: varchar('category', { length: 100 }).default('Convidado').notNull(),
    notes: encryptedText('notes', 'event_guests.notes'),
    externalId: varchar('external_id', { length: 100 }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('event_guests_event_id_idx').on(table.eventId),
    index('event_guests_email_idx').on(table.eventId, table.email),
    index('event_guests_phone_idx').on(table.eventId, table.phone),
  ]
);

// Event Invitations
export const eventInvitations = pgTable(
  'event_invitations',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    guestId: integer('guest_id')
      .notNull()
      .references(() => eventGuests.id, { onDelete: 'cascade' }),
    tokenHash: searchableEncryptedText('token_hash', 'event_invitations.token_hash').notNull(),
    entryCode: searchableEncryptedText('entry_code', 'event_invitations.entry_code'),
    status: varchar('status', { length: 50 }).default('pending').notNull(),
    maxEntries: integer('max_entries').default(1).notNull(),
    usedEntries: integer('used_entries').default(0).notNull(),
    validFrom: timestamp('valid_from', { withTimezone: true }),
    validUntil: timestamp('valid_until', { withTimezone: true }),
    issuedAt: timestamp('issued_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('event_invitations_token_hash_idx').on(table.tokenHash),
    uniqueIndex('event_invitations_entry_code_idx').on(table.entryCode),
    index('event_invitations_event_id_idx').on(table.eventId),
    index('event_invitations_guest_id_idx').on(table.guestId),
    index('event_invitations_status_idx').on(table.status),
  ]
);

// Event Readers (Authorized QR Code readers)
export const eventReaders = pgTable(
  'event_readers',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    active: boolean('active').default(true).notNull(),
    // Secret part of the exclusive access link (rotating it revokes the old link)
    accessNonce: varchar('access_nonce', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('event_readers_event_id_idx').on(table.eventId),
    index('event_readers_user_id_idx').on(table.userId),
    uniqueIndex('event_readers_event_user_idx').on(table.eventId, table.userId),
  ]
);

// Event DJs (Authorized DJ users who can manage the playlist)
// Messages guests leave on the event wall ("Mural de recados"). The WhatsApp number is only
// for the event owner; the Telão and other guests only see the name and the message.
export const eventMessages = pgTable(
  'event_messages',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    guestName: varchar('guest_name', { length: 80 }).notNull(),
    guestPhone: encryptedText('guest_phone', 'event_messages.guest_phone').notNull(),
    message: text('message').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('event_messages_event_created_idx').on(table.eventId, table.createdAt)]
);

export const eventDjs = pgTable(
  'event_djs',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    active: boolean('active').default(true).notNull(),
    // Secret part of the exclusive access link (rotating it revokes the old link)
    accessNonce: varchar('access_nonce', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('event_djs_event_id_idx').on(table.eventId),
    index('event_djs_user_id_idx').on(table.userId),
    uniqueIndex('event_djs_event_user_idx').on(table.eventId, table.userId),
  ]
);

// Event Checkins
export const eventCheckins = pgTable(
  'event_checkins',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    invitationId: integer('invitation_id')
      .notNull()
      .references(() => eventInvitations.id, { onDelete: 'cascade' }),
    guestId: integer('guest_id')
      .notNull()
      .references(() => eventGuests.id, { onDelete: 'cascade' }),
    readerUserId: integer('reader_user_id').references(() => users.id, { onDelete: 'set null' }),
    deviceIdentifier: varchar('device_identifier', { length: 255 }),
    checkedInAt: timestamp('checked_in_at', { withTimezone: true }).defaultNow().notNull(),
    result: varchar('result', { length: 50 }).notNull(),
  },
  (table) => [
    index('event_checkins_event_id_idx').on(table.eventId),
    index('event_checkins_invitation_id_idx').on(table.invitationId),
    index('event_checkins_guest_id_idx').on(table.guestId),
    index('event_checkins_reader_user_id_idx').on(table.readerUserId),
    index('event_checkins_checked_in_at_idx').on(table.checkedInAt),
  ]
);

// Invitation Deliveries
export const invitationDeliveries = pgTable(
  'invitation_deliveries',
  {
    id: serial('id').primaryKey(),
    invitationId: integer('invitation_id')
      .notNull()
      .references(() => eventInvitations.id, { onDelete: 'cascade' }),
    channel: varchar('channel', { length: 50 }).notNull(),
    destination: varchar('destination', { length: 255 }).notNull(),
    status: varchar('status', { length: 50 }).default('pending').notNull(),
    providerMessageId: varchar('provider_message_id', { length: 255 }),
    attempts: integer('attempts').default(0).notNull(),
    errorMessage: text('error_message'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('invitation_deliveries_invitation_id_idx').on(table.invitationId),
    index('invitation_deliveries_channel_status_idx').on(table.channel, table.status),
  ]
);

export const eventSurveyCriteria = pgTable(
  'event_survey_criteria',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    title: varchar('title', { length: 100 }).notNull(),
    position: integer('position').default(0).notNull(),
    active: boolean('active').default(true).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('event_survey_criteria_event_idx').on(table.eventId),
    uniqueIndex('event_survey_criteria_event_title_idx').on(table.eventId, sql`lower(${table.title})`),
  ]
);

export const eventSurveyLinks = pgTable(
  'event_survey_links',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    invitationId: integer('invitation_id')
      .notNull()
      .references(() => eventInvitations.id, { onDelete: 'cascade' }),
    guestId: integer('guest_id')
      .notNull()
      .references(() => eventGuests.id, { onDelete: 'cascade' }),
    tokenHash: searchableEncryptedText('token_hash', 'event_survey_links.token_hash').notNull(),
    scheduledAt: timestamp('scheduled_at', { withTimezone: true }).notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    eligibilityOverride: boolean('eligibility_override').default(false).notNull(),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('event_survey_links_invitation_idx').on(table.invitationId),
    uniqueIndex('event_survey_links_token_idx').on(table.tokenHash),
    index('event_survey_links_event_idx').on(table.eventId),
    index('event_survey_links_scheduled_idx').on(table.scheduledAt, table.sentAt),
  ]
);

export const eventSurveyDeliveries = pgTable(
  'event_survey_deliveries',
  {
    id: serial('id').primaryKey(),
    surveyLinkId: integer('survey_link_id')
      .notNull()
      .references(() => eventSurveyLinks.id, { onDelete: 'cascade' }),
    channel: varchar('channel', { length: 20 }).notNull(),
    destination: varchar('destination', { length: 255 }).notNull(),
    status: varchar('status', { length: 20 }).default('pending').notNull(),
    attempts: integer('attempts').default(0).notNull(),
    errorMessage: text('error_message'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('event_survey_deliveries_link_channel_idx').on(table.surveyLinkId, table.channel),
    index('event_survey_deliveries_status_idx').on(table.status),
  ]
);

export const eventSurveyResponses = pgTable(
  'event_survey_responses',
  {
    id: serial('id').primaryKey(),
    surveyLinkId: integer('survey_link_id')
      .notNull()
      .references(() => eventSurveyLinks.id, { onDelete: 'cascade' }),
    comment: text('comment'),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex('event_survey_responses_link_idx').on(table.surveyLinkId)]
);

export const eventSurveyRatings = pgTable(
  'event_survey_ratings',
  {
    id: serial('id').primaryKey(),
    responseId: integer('response_id')
      .notNull()
      .references(() => eventSurveyResponses.id, { onDelete: 'cascade' }),
    criterionId: integer('criterion_id')
      .notNull()
      .references(() => eventSurveyCriteria.id, { onDelete: 'cascade' }),
    rating: integer('rating').notNull(),
    comment: text('comment'),
  },
  (table) => [
    uniqueIndex('event_survey_ratings_response_criterion_idx').on(table.responseId, table.criterionId),
    index('event_survey_ratings_criterion_idx').on(table.criterionId),
  ]
);

// Event Audit Logs
export const eventAuditLogs = pgTable(
  'event_audit_logs',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    action: varchar('action', { length: 100 }).notNull(),
    entityType: varchar('entity_type', { length: 100 }).notNull(),
    entityId: integer('entity_id'),
    metadata: jsonb('metadata'),
    ipAddress: varchar('ip_address', { length: 45 }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('event_audit_logs_event_id_idx').on(table.eventId),
    index('event_audit_logs_user_id_idx').on(table.userId),
    index('event_audit_logs_action_idx').on(table.action),
    index('event_audit_logs_created_at_idx').on(table.createdAt),
  ]
);

// Platform-wide audit trail (super admin screen). Unlike event_audit_logs it has no foreign key to
// events, so the record of an event survives the event's deletion; actor and event names are
// snapshotted for the same reason.
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    actorEmail: varchar('actor_email', { length: 255 }),
    actorName: varchar('actor_name', { length: 255 }),
    action: varchar('action', { length: 100 }).notNull(),
    entityType: varchar('entity_type', { length: 100 }).notNull(),
    entityId: integer('entity_id'),
    eventId: integer('event_id'),
    eventTitle: varchar('event_title', { length: 255 }),
    description: text('description'),
    metadata: jsonb('metadata'),
    ipAddress: varchar('ip_address', { length: 45 }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('audit_logs_created_at_idx').on(table.createdAt),
    index('audit_logs_action_idx').on(table.action),
    index('audit_logs_user_id_idx').on(table.userId),
    index('audit_logs_event_id_idx').on(table.eventId),
  ]
);

// In-app retention notices for event owners and administrators.
export const notifications = pgTable(
  'notifications',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    eventId: integer('event_id').references(() => events.id, { onDelete: 'set null' }),
    type: varchar('type', { length: 50 }).notNull(),
    level: varchar('level', { length: 20 }).notNull(),
    title: varchar('title', { length: 255 }).notNull(),
    message: text('message').notNull(),
    metadata: jsonb('metadata'),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('notifications_user_created_idx').on(table.userId, table.createdAt),
    index('notifications_user_read_idx').on(table.userId, table.readAt),
  ]
);

// One retention alert per event and level, preventing duplicate notices and e-mails.
export const eventRetentionAlerts = pgTable(
  'event_retention_alerts',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    level: varchar('level', { length: 20 }).notNull(),
    deletionAt: timestamp('deletion_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('event_retention_alert_event_level_idx').on(table.eventId, table.level),
  ]
);

// Relations
export const usersRelations = relations(users, ({ many }) => ({
  events: many(events),
  eventUsers: many(eventUsers),
  eventReaders: many(eventReaders),
  auditLogs: many(eventAuditLogs),
  passwordResetTokens: many(passwordResetTokens),
}));

export const eventsRelations = relations(events, ({ one, many }) => ({
  user: one(users, {
    fields: [events.userId],
    references: [users.id],
  }),
  photos: many(photos),
  musicRequests: many(musicRequests),
  eventUsers: many(eventUsers),
  guests: many(eventGuests),
  invitations: many(eventInvitations),
  readers: many(eventReaders),
  checkins: many(eventCheckins),
  auditLogs: many(eventAuditLogs),
}));

export const photosRelations = relations(photos, ({ one }) => ({
  event: one(events, {
    fields: [photos.eventId],
    references: [events.id],
  }),
}));

export const musicRequestsRelations = relations(musicRequests, ({ one }) => ({
  event: one(events, {
    fields: [musicRequests.eventId],
    references: [events.id],
  }),
}));

export const eventUsersRelations = relations(eventUsers, ({ one }) => ({
  event: one(events, {
    fields: [eventUsers.eventId],
    references: [events.id],
  }),
  user: one(users, {
    fields: [eventUsers.userId],
    references: [users.id],
  }),
}));

export const eventGuestsRelations = relations(eventGuests, ({ one, many }) => ({
  event: one(events, {
    fields: [eventGuests.eventId],
    references: [events.id],
  }),
  invitations: many(eventInvitations),
  checkins: many(eventCheckins),
}));

export const eventInvitationsRelations = relations(eventInvitations, ({ one, many }) => ({
  event: one(events, {
    fields: [eventInvitations.eventId],
    references: [events.id],
  }),
  guest: one(eventGuests, {
    fields: [eventInvitations.guestId],
    references: [eventGuests.id],
  }),
  deliveries: many(invitationDeliveries),
  checkins: many(eventCheckins),
}));

export const eventReadersRelations = relations(eventReaders, ({ one }) => ({
  event: one(events, {
    fields: [eventReaders.eventId],
    references: [events.id],
  }),
  user: one(users, {
    fields: [eventReaders.userId],
    references: [users.id],
  }),
}));

export const eventDjsRelations = relations(eventDjs, ({ one }) => ({
  event: one(events, {
    fields: [eventDjs.eventId],
    references: [events.id],
  }),
  user: one(users, {
    fields: [eventDjs.userId],
    references: [users.id],
  }),
}));

export const eventCheckinsRelations = relations(eventCheckins, ({ one }) => ({
  event: one(events, {
    fields: [eventCheckins.eventId],
    references: [events.id],
  }),
  invitation: one(eventInvitations, {
    fields: [eventCheckins.invitationId],
    references: [eventInvitations.id],
  }),
  guest: one(eventGuests, {
    fields: [eventCheckins.guestId],
    references: [eventGuests.id],
  }),
  reader: one(users, {
    fields: [eventCheckins.readerUserId],
    references: [users.id],
  }),
}));

export const invitationDeliveriesRelations = relations(invitationDeliveries, ({ one }) => ({
  invitation: one(eventInvitations, {
    fields: [invitationDeliveries.invitationId],
    references: [eventInvitations.id],
  }),
}));

export const eventAuditLogsRelations = relations(eventAuditLogs, ({ one }) => ({
  event: one(events, {
    fields: [eventAuditLogs.eventId],
    references: [events.id],
  }),
  user: one(users, {
    fields: [eventAuditLogs.userId],
    references: [users.id],
  }),
}));

// Password Reset Tokens table
export const passwordResetTokens = pgTable(
  'password_reset_tokens',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: varchar('token_hash', { length: 255 }).notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  }
);

// Two-step verification: the secret shared with the person's authenticator app
export const userTwoFactor = pgTable('user_two_factor', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: 'cascade' }),
  secret: encryptedText('secret', 'user_two_factor.secret').notNull(),
  // Null while the person has not confirmed the first code
  enabledAt: timestamp('enabled_at', { withTimezone: true }),
  // 30-second step of the last accepted code, so none is accepted twice
  lastUsedStep: integer('last_used_step'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const userRecoveryCodes = pgTable(
  'user_recovery_codes',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: varchar('code_hash', { length: 64 }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('user_recovery_codes_user_idx').on(table.userId)]
);

/** PIN sent by e-mail to confirm a suspicious login. Only its hash is stored. */
export const loginPins = pgTable(
  'login_pins',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    pinHash: varchar('pin_hash', { length: 64 }).notNull(),
    attempts: integer('attempts').default(0).notNull(),
    sends: integer('sends').default(1).notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('login_pins_user_idx').on(table.userId)]
);

export const passwordResetTokensRelations = relations(passwordResetTokens, ({ one }) => ({
  user: one(users, {
    fields: [passwordResetTokens.userId],
    references: [users.id],
  }),
}));

// Plans table — defines commercial tiers (personal vs event company), storage & AI quotas
export const plans = pgTable('plans', {
  id: serial('id').primaryKey(),
  slug: varchar('slug', { length: 50 }).notNull().unique(),
  name: varchar('name', { length: 120 }).notNull(),
  description: text('description'),
  segment: varchar('segment', { length: 20 }).notNull(),
  priceCents: integer('price_cents').default(0).notNull(),
  billingInterval: varchar('billing_interval', { length: 20 }).default('monthly').notNull(),
  storageLimitBytes: bigint('storage_limit_bytes', { mode: 'number' }).notNull(),
  aiCreditsMonthly: integer('ai_credits_monthly').default(0).notNull(),
  maxActiveEvents: integer('max_active_events'),
  maxMembers: integer('max_members').default(1),
  retentionDays: integer('retention_days'),
  features: jsonb('features').$type<PlanFeatures>().notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  sortOrder: integer('sort_order').default(0).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// Organizations / Workspaces — personal (1 member) or event company (multi-member)
export const organizations = pgTable(
  'organizations',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 255 }).notNull(),
    slug: varchar('slug', { length: 120 }).notNull().unique(),
    type: varchar('type', { length: 20 }).default('personal').notNull(),
    ownerUserId: integer('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    document: encryptedText('document', 'organizations.document'),
    logoUrl: text('logo_url'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('organizations_owner_user_id_idx').on(table.ownerUserId),
    index('organizations_type_idx').on(table.type),
  ]
);

export interface EventMetricsSnapshot {
  totalGuests: number;
  totalInvitations: number;
  sentEmail: number;
  sentWhatsApp: number;
  pendingDeliveries: number;
  failedDeliveries: number;
  totalCheckins: number;
  absentGuests: number;
  attendanceRate: number;
  categoryBreakdown: Array<{ category: string; total: number; present: number }>;
  satisfaction: {
    totalResponses: number;
    ratings: Array<{ criterionId: number; title: string; average: number; count: number }>;
    comments: Array<{ service: string | null; comment: string; submittedAt: string }>;
  };
}

export const eventMetricArchives = pgTable(
  'event_metric_archives',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    sourceEventId: integer('source_event_id').notNull().unique(),
    eventTitle: varchar('event_title', { length: 255 }).notNull(),
    eventDate: timestamp('event_date', { withTimezone: true }),
    category: varchar('category', { length: 100 }),
    metrics: jsonb('metrics').$type<EventMetricsSnapshot>().notNull(),
    archivedAt: timestamp('archived_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('event_metric_archives_org_archived_idx').on(table.organizationId, table.archivedAt),
  ]
);

export const organizationMarketingContacts = pgTable(
  'organization_marketing_contacts',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 255 }).notNull(),
    email: varchar('email', { length: 255 }).notNull(),
    emailNormalized: varchar('email_normalized', { length: 255 }).notNull(),
    marketingConsent: boolean('marketing_consent').default(false).notNull(),
    consentUpdatedAt: timestamp('consent_updated_at', { withTimezone: true }),
    sourceEventId: integer('source_event_id'),
    sourceEventTitle: varchar('source_event_title', { length: 255 }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('organization_marketing_contacts_org_email_idx').on(table.organizationId, table.emailNormalized),
    index('organization_marketing_contacts_consent_idx').on(table.organizationId, table.marketingConsent),
  ]
);

export const marketingCampaigns = pgTable(
  'marketing_campaigns',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    createdByUserId: integer('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    subject: varchar('subject', { length: 200 }).notNull(),
    body: text('body').notNull(),
    status: varchar('status', { length: 20 }).default('sending').notNull(),
    recipientCount: integer('recipient_count').default(0).notNull(),
    sentCount: integer('sent_count').default(0).notNull(),
    failedCount: integer('failed_count').default(0).notNull(),
    skippedCount: integer('skipped_count').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [index('marketing_campaigns_org_created_idx').on(table.organizationId, table.createdAt)]
);

export const marketingCampaignDeliveries = pgTable(
  'marketing_campaign_deliveries',
  {
    id: serial('id').primaryKey(),
    campaignId: integer('campaign_id')
      .notNull()
      .references(() => marketingCampaigns.id, { onDelete: 'cascade' }),
    emailNormalized: varchar('email_normalized', { length: 255 }).notNull(),
    email: varchar('email', { length: 255 }).notNull(),
    status: varchar('status', { length: 20 }).default('pending').notNull(),
    errorMessage: text('error_message'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('marketing_campaign_deliveries_campaign_email_idx').on(table.campaignId, table.emailNormalized),
    index('marketing_campaign_deliveries_campaign_status_idx').on(table.campaignId, table.status),
  ]
);

// Organization Members — team roles inside an event company workspace
export const organizationMembers = pgTable(
  'organization_members',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: varchar('role', { length: 30 }).default('owner').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('org_members_org_user_idx').on(table.organizationId, table.userId),
    index('org_members_user_id_idx').on(table.userId),
  ]
);

// Subscriptions — links an organization to its active plan and optional add-on quotas
export const subscriptions = pgTable(
  'subscriptions',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    planId: integer('plan_id')
      .notNull()
      .references(() => plans.id),
    status: varchar('status', { length: 30 }).default('active').notNull(),
    currentPeriodStart: timestamp('current_period_start', { withTimezone: true }).defaultNow().notNull(),
    currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
    extraStorageBytes: bigint('extra_storage_bytes', { mode: 'number' }).default(0).notNull(),
    extraAiCredits: integer('extra_ai_credits').default(0).notNull(),
    externalCustomerId: varchar('external_customer_id', { length: 255 }),
    externalSubscriptionId: varchar('external_subscription_id', { length: 255 }),
    // Set when the customer cancels; the plan stays until currentPeriodEnd
    canceledAt: timestamp('canceled_at', { withTimezone: true }),
    cancelReason: varchar('cancel_reason', { length: 500 }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('subscriptions_org_unique_idx').on(table.organizationId),
    index('subscriptions_plan_id_idx').on(table.planId),
  ]
);

// Organization Usage — real-time tracked storage, active events, and AI credits in current cycle
export const organizationUsage = pgTable('organization_usage', {
  organizationId: integer('organization_id')
    .primaryKey()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  storageBytesUsed: bigint('storage_bytes_used', { mode: 'number' }).default(0).notNull(),
  activeEventsCount: integer('active_events_count').default(0).notNull(),
  aiPeriodStart: timestamp('ai_period_start', { withTimezone: true }).defaultNow().notNull(),
  aiCreditsUsed: integer('ai_credits_used').default(0).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// AI Usage Logs — audit trail of AI moderation operations charged against plan quota
export const aiUsageLogs = pgTable(
  'ai_usage_logs',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    eventId: integer('event_id').references(() => events.id, { onDelete: 'set null' }),
    photoId: integer('photo_id').references(() => photos.id, { onDelete: 'set null' }),
    provider: varchar('provider', { length: 50 }).default('sightengine').notNull(),
    operation: varchar('operation', { length: 50 }).default('moderation').notNull(),
    creditsCharged: integer('credits_charged').default(1).notNull(),
    outcome: varchar('outcome', { length: 30 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('ai_usage_logs_org_created_idx').on(table.organizationId, table.createdAt),
    index('ai_usage_logs_event_id_idx').on(table.eventId),
  ]
);

// Payments of the plans — a paid plan is only activated by a row that reaches "paid"
export const planPayments = pgTable(
  'plan_payments',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    // Owner who started the checkout
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Id of the charge at the payment provider
    gatewayId: varchar('gateway_id', { length: 100 }),
    planSlug: varchar('plan_slug', { length: 50 }).notNull(),
    planName: varchar('plan_name', { length: 120 }).notNull(),
    amountCents: integer('amount_cents').notNull(),
    method: varchar('method', { length: 20 }).notNull(),
    // pending, paid, failed, expired or canceled
    status: varchar('status', { length: 20 }).default('pending').notNull(),
    failureReason: text('failure_reason'),
    paymentCode: text('payment_code'),
    cardLast4: varchar('card_last4', { length: 4 }),
    customerName: varchar('customer_name', { length: 255 }).notNull(),
    customerDocument: encryptedText('customer_document', 'plan_payments.customer_document').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('plan_payments_org_idx').on(table.organizationId),
    uniqueIndex('plan_payments_gateway_idx').on(table.gatewayId),
    uniqueIndex('plan_payments_one_pending_idx').on(table.organizationId).where(sql`status = 'pending'`),
  ]
);

// Inferred Types
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type Plan = typeof plans.$inferSelect;
export type NewPlan = typeof plans.$inferInsert;

export type Organization = typeof organizations.$inferSelect;
export type NewOrganization = typeof organizations.$inferInsert;

export type OrganizationMember = typeof organizationMembers.$inferSelect;
export type NewOrganizationMember = typeof organizationMembers.$inferInsert;

export type Subscription = typeof subscriptions.$inferSelect;
export type NewSubscription = typeof subscriptions.$inferInsert;

export type OrganizationUsage = typeof organizationUsage.$inferSelect;
export type NewOrganizationUsage = typeof organizationUsage.$inferInsert;

export type PlanPayment = typeof planPayments.$inferSelect;

export type AiUsageLog = typeof aiUsageLogs.$inferSelect;
export type NewAiUsageLog = typeof aiUsageLogs.$inferInsert;

export type Event = typeof events.$inferSelect;
export type NewEvent = typeof events.$inferInsert;

export type Photo = typeof photos.$inferSelect;
export type NewPhoto = typeof photos.$inferInsert;

export type MusicRequest = typeof musicRequests.$inferSelect;
export type NewMusicRequest = typeof musicRequests.$inferInsert;

export type EventUser = typeof eventUsers.$inferSelect;
export type NewEventUser = typeof eventUsers.$inferInsert;

export type EventGuest = typeof eventGuests.$inferSelect;
export type NewEventGuest = typeof eventGuests.$inferInsert;

export type EventInvitation = typeof eventInvitations.$inferSelect;
export type NewEventInvitation = typeof eventInvitations.$inferInsert;

export type EventReader = typeof eventReaders.$inferSelect;
export type NewEventReader = typeof eventReaders.$inferInsert;

export type EventMessage = typeof eventMessages.$inferSelect;
export type NewEventMessage = typeof eventMessages.$inferInsert;
export type EventDj = typeof eventDjs.$inferSelect;
export type NewEventDj = typeof eventDjs.$inferInsert;

export type EventCheckin = typeof eventCheckins.$inferSelect;
export type NewEventCheckin = typeof eventCheckins.$inferInsert;

export type InvitationDelivery = typeof invitationDeliveries.$inferSelect;
export type NewInvitationDelivery = typeof invitationDeliveries.$inferInsert;

export type EventAuditLog = typeof eventAuditLogs.$inferSelect;
export type NewEventAuditLog = typeof eventAuditLogs.$inferInsert;

export type AuditLog = typeof auditLogs.$inferSelect;
export type NewAuditLog = typeof auditLogs.$inferInsert;

export type PasswordResetToken = typeof passwordResetTokens.$inferSelect;
export type NewPasswordResetToken = typeof passwordResetTokens.$inferInsert;

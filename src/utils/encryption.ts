import crypto from 'node:crypto';
import { customType } from 'drizzle-orm/pg-core';
import { env } from '../config/env.js';

/**
 * Encryption of sensitive columns (AES-256-GCM), on when DATA_ENCRYPTION_KEY is set. The columns below
 * encrypt and decrypt by themselves, so the rest of the code keeps reading and writing plain values.
 *
 * Rows written before the key existed stay readable; `npm run encrypt-data` converts them. Losing the
 * key means losing the data: back it up outside the server.
 */
const PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;

function deriveKey(purpose: 'data' | 'lookup'): Buffer | null {
  if (!env.DATA_ENCRYPTION_KEY) return null;
  return crypto.createHmac('sha256', Buffer.from(env.DATA_ENCRYPTION_KEY, 'base64')).update(purpose).digest();
}

export const isEncrypted = (value: string): boolean => value.startsWith(PREFIX);

function seal(plain: string, column: string, iv: Buffer): string {
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey('data')!, iv);
  // Tied to the column, so a value copied to another one does not decrypt
  cipher.setAAD(Buffer.from(column));
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

/** Same text, different result every time. */
export function encrypt(plain: string, column: string): string {
  return env.DATA_ENCRYPTION_KEY ? seal(plain, column, crypto.randomBytes(IV_BYTES)) : plain;
}

/** Same text, same result: keeps unique indexes and equality searches working. */
export function encryptSearchable(plain: string, column: string): string {
  const key = deriveKey('lookup');
  if (!key) return plain;
  const iv = crypto.createHmac('sha256', key).update(`${column}:${plain}`).digest().subarray(0, IV_BYTES);
  return seal(plain, column, iv);
}

export function decrypt(stored: string, column: string): string {
  if (!isEncrypted(stored)) return stored;
  const key = deriveKey('data');
  if (!key) throw new Error(`DATA_ENCRYPTION_KEY ausente: não é possível ler ${column}.`);
  const raw = Buffer.from(stored.slice(PREFIX.length), 'base64');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(column));
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    throw new Error(`Não foi possível decifrar ${column}: a DATA_ENCRYPTION_KEY não é a que gravou o dado.`);
  }
}

/**
 * What the column may hold for a value typed by someone: encrypted or, until `npm run encrypt-data`
 * runs, plain. Encrypted text copied from the database is never accepted as if it were the value.
 */
export function storedCandidates(plain: string, column: string): string[] {
  if (plain.toLowerCase().startsWith(PREFIX)) return [];
  return Array.from(new Set([encryptSearchable(plain, column), plain]));
}

/** Text column kept encrypted. `label` is "table.column". */
export const encryptedText = (name: string, label: string) =>
  customType<{ data: string; driverData: string }>({
    dataType: () => 'text',
    toDriver: (value) => encrypt(value, label),
    fromDriver: (value) => decrypt(value, label),
  })(name);

/** Encrypted text column that can still be unique and searched by its exact value (see storedCandidates). */
export const searchableEncryptedText = (name: string, label: string) =>
  customType<{ data: string; driverData: string }>({
    dataType: () => 'text',
    toDriver: (value) => encryptSearchable(value, label),
    fromDriver: (value) => decrypt(value, label),
  })(name);

export const ENCRYPTED_COLUMNS = [
  { table: 'user_two_factor', column: 'secret', searchable: false },
  { table: 'event_guests', column: 'notes', searchable: false },
  { table: 'event_messages', column: 'guest_phone', searchable: false },
  { table: 'organizations', column: 'document', searchable: false },
  { table: 'plan_payments', column: 'customer_document', searchable: false },
  { table: 'event_invitations', column: 'token_hash', searchable: true },
  { table: 'event_invitations', column: 'entry_code', searchable: true },
  { table: 'event_survey_links', column: 'token_hash', searchable: true },
] as const;

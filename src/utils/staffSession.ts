import crypto from 'node:crypto';

/**
 * Fingerprint of the exclusive link's secret, carried by the sessions that link opens. Regenerating
 * the link changes the secret, so sessions opened with the previous one stop matching.
 */
export function staffSessionKey(nonce: string): string {
  return crypto.createHash('sha256').update(`staff-session:${nonce}`).digest('base64url').slice(0, 22);
}

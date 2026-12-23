import { DrizzleQueryError } from 'drizzle-orm';
import pg from 'pg';

const PG_UNIQUE_VIOLATION = '23505';

/** Largest value of the integer id columns. */
export const MAX_DB_ID = 2_147_483_647;

/**
 * Returns the Postgres error code of a database error.
 *
 * Since drizzle-orm 0.44, driver errors are wrapped in a `DrizzleQueryError`
 * and the original `pg` error (which carries `code`) lives in `cause`.
 */
export function getPgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Error raised by a query. Its message carries the SQL text, so it must never reach the client. */
export function isDatabaseError(error: unknown): boolean {
  return error instanceof DrizzleQueryError || error instanceof pg.DatabaseError;
}

/** Class 22: a value the client sent does not fit the column (out of range, too long, NUL byte...). */
export function isInvalidValueError(error: unknown): boolean {
  return isDatabaseError(error) && /^22[0-9A-Z]{3}$/.test(getPgErrorCode(error) ?? '');
}

export function isUniqueViolation(error: unknown): boolean {
  return getPgErrorCode(error) === PG_UNIQUE_VIOLATION;
}

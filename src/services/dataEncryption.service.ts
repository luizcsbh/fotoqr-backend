import { sql } from 'drizzle-orm';
import { db } from '../config/database.js';
import { env } from '../config/env.js';
import { decrypt, encrypt, encryptSearchable, ENCRYPTED_COLUMNS, isEncrypted } from '../utils/encryption.js';

const BATCH_SIZE = 500;

/** Current type of the column, or null when its table does not exist in this database. */
async function columnType(table: string, column: string): Promise<string | null> {
  const result = await db.execute(sql`
    SELECT data_type FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = ${table} AND column_name = ${column}`);
  return (result.rows[0]?.data_type as string | undefined) ?? null;
}

/** Encrypted values are longer than the original VARCHAR limits. Changing to TEXT rewrites nothing. */
export async function widenEncryptedColumns(): Promise<void> {
  for (const { table, column } of ENCRYPTED_COLUMNS) {
    if ((await columnType(table, column)) === 'character varying') {
      await db.execute(sql`ALTER TABLE ${sql.identifier(table)} ALTER COLUMN ${sql.identifier(column)} TYPE TEXT`);
    }
  }
}

/** Fails when the database holds data this server's key cannot read, before anything new is written. */
export async function assertEncryptionKeyMatches(): Promise<void> {
  for (const { table, column } of ENCRYPTED_COLUMNS) {
    if (!(await columnType(table, column))) continue;
    const name = sql.identifier(column);
    const result = await db.execute(
      sql`SELECT ${name} AS value FROM ${sql.identifier(table)} WHERE ${name} LIKE 'enc:v1:%' LIMIT 1`
    );
    if (result.rows[0]) decrypt(result.rows[0].value as string, `${table}.${column}`);
  }
}

/** Converts the rows already stored, in either direction. Can be interrupted and run again. */
export async function convertStoredData(mode: 'encrypt' | 'decrypt'): Promise<Record<string, number>> {
  if (!env.DATA_ENCRYPTION_KEY) throw new Error('Defina DATA_ENCRYPTION_KEY antes de converter os dados.');
  await widenEncryptedColumns();
  await assertEncryptionKeyMatches();

  const converted: Record<string, number> = {};
  for (const { table, column, searchable } of ENCRYPTED_COLUMNS) {
    if (!(await columnType(table, column))) continue;
    const label = `${table}.${column}`;
    const tableName = sql.identifier(table);
    const columnName = sql.identifier(column);
    converted[label] = 0;

    for (let lastId = 0; ; ) {
      const { rows } = await db.execute(sql`
        SELECT id, ${columnName} AS value FROM ${tableName}
        WHERE id > ${lastId} AND ${columnName} IS NOT NULL ORDER BY id LIMIT ${BATCH_SIZE}`);
      if (rows.length === 0) break;
      lastId = Number(rows[rows.length - 1].id);

      for (const row of rows) {
        const value = row.value as string;
        if (isEncrypted(value) === (mode === 'encrypt')) continue;
        const next =
          mode === 'decrypt' ? decrypt(value, label) : searchable ? encryptSearchable(value, label) : encrypt(value, label);
        // The old value in the condition keeps an edit made by the running server meanwhile
        await db.execute(
          sql`UPDATE ${tableName} SET ${columnName} = ${next} WHERE id = ${row.id} AND ${columnName} = ${value}`
        );
        converted[label] += 1;
      }
    }
  }
  return converted;
}

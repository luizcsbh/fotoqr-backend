import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as schema from '../../src/models/schema.js';

/**
 * In-memory Postgres with the current schema, to replace src/config/database.js:
 *
 *   vi.mock('../src/config/database.js', async () => (await import('./helpers/memoryDatabase.js')).createMemoryDatabase());
 *
 * Tests using it never reach the DATABASE_URL of the .env file.
 */
export async function createMemoryDatabase() {
  const client = await PGlite.create();
  const statements = await generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema));
  await client.exec(statements.join('\n'));
  const db = drizzle(client, { schema });
  return { db, default: db, pool: client, checkDatabaseConnection: async () => true };
}

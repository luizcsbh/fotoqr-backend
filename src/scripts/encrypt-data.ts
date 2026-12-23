/**
 * npm run encrypt-data                encrypts the sensitive data already stored
 * npm run encrypt-data -- --decrypt   goes back to plain text (before removing DATA_ENCRYPTION_KEY)
 *
 * Uses DATABASE_URL and DATA_ENCRYPTION_KEY of the .env. Run it only after the server using this
 * database is on this version and has the SAME key; an older version cannot read encrypted data.
 */
import { pool } from '../config/database.js';
import { convertStoredData } from '../services/dataEncryption.service.js';

const mode = process.argv.includes('--decrypt') ? 'decrypt' : 'encrypt';

try {
  const converted = await convertStoredData(mode);
  console.log(mode === 'encrypt' ? 'Dados criptografados:' : 'Dados descriptografados:');
  console.table(converted);
} catch (error) {
  console.error(`Conversão interrompida: ${error instanceof Error ? error.message.split('\n')[0] : 'erro desconhecido'}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}

import { ensureSchema } from '../config/ensureSchema.js';
import { pool } from '../config/database.js';
import { processExpiredEventRetention } from '../services/eventRetention.service.js';
import { logger } from '../utils/logger.js';

async function main(): Promise<void> {
  await ensureSchema();
  const stats = await processExpiredEventRetention();
  logger.info(
    `[retention] Script concluído: ${stats.alerts} alerta(s) criado(s), ${stats.deleted} evento(s) excluído(s)`
  );
  await pool.end();
}

main().catch(async (error) => {
  logger.error('[retention] Falha no script de retenção:', error);
  await pool.end();
  process.exit(1);
});

import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { pool } from '../config/database.js';
import { env } from '../config/env.js';
import { recordAudit } from '../services/audit.service.js';

/**
 * npm run reset-2fa — for someone who lost both the phone and the recovery codes. Confirm who is
 * asking before running it: afterwards the password alone opens the account.
 */
async function main(): Promise<void> {
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    const databaseUrl = new URL(env.DATABASE_URL);
    stdout.write(`Banco configurado: ${databaseUrl.hostname}${databaseUrl.pathname}\n`);
    stdout.write('Este comando desativa a verificação em duas etapas da conta nesse banco, inclusive se for produção.\n');
    if ((await terminal.question('Para continuar, digite DESATIVAR 2FA: ')).trim() !== 'DESATIVAR 2FA') {
      stdout.write('Operação cancelada; nada foi alterado.\n');
      return;
    }
    const email = (await terminal.question('E-mail da conta: ')).trim().toLowerCase();
    const { rows } = await pool.query<{ id: number; email: string }>(
      'SELECT u.id, u.email FROM users u JOIN user_two_factor t ON t.user_id = u.id WHERE lower(u.email) = $1',
      [email]
    );
    if (rows.length !== 1) throw new Error('Nenhuma conta com verificação em duas etapas foi encontrada para esse e-mail.');

    // One statement: the codes, the secret and the open sessions go together or not at all
    await pool.query(
      `WITH codes AS (DELETE FROM user_recovery_codes WHERE user_id = $1),
            secret AS (DELETE FROM user_two_factor WHERE user_id = $1)
       UPDATE users SET token_version = token_version + 1, updated_at = NOW() WHERE id = $1`,
      [rows[0].id]
    );
    await recordAudit({
      actor: { id: rows[0].id, email: rows[0].email },
      action: 'TWO_FACTOR_DISABLE',
      entityType: 'user',
      entityId: rows[0].id,
      description: 'Verificação em duas etapas removida pelo comando reset-2fa no servidor',
    });
    stdout.write('Verificação em duas etapas desativada e sessões encerradas. Peça para a pessoa ativá-la de novo.\n');
  } finally {
    terminal.close();
  }
}

main()
  .catch((error: unknown) => {
    stdout.write(`${error instanceof Error ? error.message.split('\n')[0] : 'Não foi possível concluir.'}\n`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());

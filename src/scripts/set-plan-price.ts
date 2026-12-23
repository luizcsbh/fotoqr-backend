import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { pool } from '../config/database.js';
import { env } from '../config/env.js';
import { recordAudit } from '../services/audit.service.js';

/**
 * npm run set-plan-price — changes the price of a plan. The database decides the price; the values in
 * plan.service.ts are only used to create a plan that does not exist yet.
 */
const format = (cents: number) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

async function main(): Promise<void> {
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    const databaseUrl = new URL(env.DATABASE_URL);
    stdout.write(`Banco configurado: ${databaseUrl.hostname}${databaseUrl.pathname}\n`);
    const { rows } = await pool.query<{ slug: string; name: string; price_cents: number }>(
      'SELECT slug, name, price_cents FROM plans WHERE price_cents > 0 ORDER BY sort_order, id'
    );
    for (const plan of rows) stdout.write(`  ${plan.slug} — ${plan.name}: ${format(plan.price_cents)}\n`);

    const slug = (await terminal.question('Plano que vai mudar de preço: ')).trim();
    const plan = rows.find((item) => item.slug === slug);
    if (!plan) throw new Error('Plano pago não encontrado.');
    const typed = (await terminal.question('Novo preço em reais (ex.: 129,90): ')).trim();
    // At least R$ 1: a paid plan with price zero would be given away
    if (!/^\d{1,5}([,.]\d{2})?$/.test(typed)) throw new Error('Preço inválido.');
    const cents = Math.round(Number(typed.replace(',', '.')) * 100);
    if (cents < 100) throw new Error('O preço mínimo é R$ 1,00.');

    stdout.write(`${plan.name}: de ${format(plan.price_cents)} para ${format(cents)}. Vale para as próximas cobranças.\n`);
    if ((await terminal.question('Para confirmar, digite ALTERAR PRECO: ')).trim() !== 'ALTERAR PRECO') {
      stdout.write('Operação cancelada; nada foi alterado.\n');
      return;
    }
    await pool.query('UPDATE plans SET price_cents = $1, updated_at = NOW() WHERE slug = $2', [cents, slug]);
    await recordAudit({
      action: 'PLAN_PRICE_CHANGE',
      entityType: 'plan',
      description: `Preço do plano ${plan.name} alterado de ${format(plan.price_cents)} para ${format(cents)}`,
      metadata: { planSlug: slug, from: plan.price_cents, to: cents },
    });
    stdout.write('Preço alterado.\n');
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

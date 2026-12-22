/**
 * npm run dev:teste: opens FotoQR with the test payment gateway and a local test database.
 *
 * Nothing here touches the real environment: the backend runs from the test data folder, so it does
 * not find the project's .env (database, e-mail and WhatsApp keys). To start over, stop it and delete
 * the folder printed at startup.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const DB_PORT = 5544;
const API_PORT = 3101;
const WEB_PORT = 5174;

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frontendDir = path.resolve(backendDir, '..', 'fotoqr-frontend');
const dataDir = path.join(backendDir, 'node_modules', '.cache', 'fotoqr-teste');
const viteBin = path.join(frontendDir, 'node_modules', 'vite', 'bin', 'vite.js');

const webUrl = `http://127.0.0.1:${WEB_PORT}`;
const apiUrl = `http://localhost:${API_PORT}`;
const databaseUrl = `postgresql://postgres:postgres@127.0.0.1:${DB_PORT}/postgres`;

const children = [];

function run(script, args, options) {
  const child = spawn(process.execPath, [script, ...args], options);
  children.push(child);
  return child;
}

function waitForExit(child) {
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', resolve);
  });
}

async function waitForApi(server) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (server.exitCode !== null) break;
    const response = await fetch(`${apiUrl}/api/billing/config`).catch(() => null);
    if (response?.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error('O backend de teste não iniciou. Veja as mensagens acima.');
}

async function main() {
  if (!existsSync(viteBin)) {
    throw new Error(`Rode "npm install" em ${frontendDir} antes de abrir o ambiente de testes.`);
  }
  mkdirSync(dataDir, { recursive: true });

  const db = await PGlite.create(path.join(dataDir, 'banco'));
  const dbServer = new PGLiteSocketServer({ db, port: DB_PORT, host: '127.0.0.1', maxConnections: 50 });
  await dbServer.start();

  let isStopping = false;
  const stop = async (code) => {
    if (isStopping) return;
    isStopping = true;
    for (const child of children) child.kill();
    await dbServer.stop().catch(() => undefined);
    await db.close().catch(() => undefined);
    process.exit(code);
  };
  process.on('SIGINT', () => void stop(0));
  process.on('SIGTERM', () => void stop(0));

  try {
    const { rows } = await db.query(`SELECT to_regclass('public.users') IS NOT NULL AS ready`);
    if (!rows[0].ready) {
      console.log('Criando o banco de testes (só na primeira vez)...');
      const code = await waitForExit(
        run(
          path.join(backendDir, 'node_modules', 'drizzle-kit', 'bin.cjs'),
          [
            'push',
            '--force',
            '--dialect=postgresql',
            `--schema=${path.join(backendDir, 'src', 'models', 'schema.ts').replaceAll('\\', '/')}`,
            `--url=${databaseUrl}`,
          ],
          { cwd: dataDir, stdio: ['ignore', 'ignore', 'inherit'] }
        )
      );
      if (code !== 0) throw new Error('Não foi possível criar o banco de testes.');
    }

    const api = run(
      path.join(backendDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      [path.join(backendDir, 'src', 'server.ts')],
      {
        cwd: dataDir,
        stdio: 'inherit',
        env: {
          ...process.env,
          NODE_ENV: 'development',
          PORT: String(API_PORT),
          DATABASE_URL: databaseUrl,
          FRONTEND_URL: webUrl,
          BACKEND_PUBLIC_URL: apiUrl,
        },
      }
    );
    await waitForApi(api);

    const web = run(viteBin, ['--host', '127.0.0.1', '--port', String(WEB_PORT), '--open', '/planos'], {
      cwd: frontendDir,
      stdio: 'inherit',
      env: { ...process.env, NODE_ENV: 'development', VITE_API_URL: apiUrl },
    });

    console.log(`\nAmbiente de testes aberto em ${webUrl}/planos`);
    console.log(`Banco e fotos de teste: ${dataDir}`);
    console.log('Para encerrar, pressione Ctrl+C.\n');

    await Promise.race([waitForExit(api), waitForExit(web)]);
    await stop(1);
  } catch (error) {
    console.error(`\n${error.message}`);
    await stop(1);
  }
}

main().catch((error) => {
  console.error(`\nNão foi possível abrir o ambiente de testes: ${error.message}`);
  process.exit(1);
});

import { createDatabase, createPool } from './client';
import { runMigrations } from './migrate';

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL não definida');
  }

  const pool = createPool(connectionString, { max: 1 });
  try {
    await runMigrations(createDatabase(pool));
    console.log('Migrações aplicadas.');
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('Falha ao aplicar migrações:', error);
  process.exit(1);
});

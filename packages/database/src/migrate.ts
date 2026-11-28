import path from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { type Database } from './client';

/** Pasta gerada pelo drizzle-kit; resolvida igual a partir de src/ (testes) e dist/ (produção). */
export const MIGRATIONS_FOLDER = path.join(__dirname, '..', 'drizzle');

export async function runMigrations(db: Database): Promise<void> {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}

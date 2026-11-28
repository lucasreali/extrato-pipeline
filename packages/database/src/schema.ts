import { IMPORT_STATUSES } from '@extrato/domain';
import {
  bigint,
  char,
  date,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

export const importStatusEnum = pgEnum('import_status', IMPORT_STATUSES);

export const imports = pgTable('imports', {
  id: uuid('id').primaryKey().defaultRandom(),
  originalFilename: varchar('original_filename', { length: 255 }),
  storageKey: text('storage_key').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  status: importStatusEnum('status').notNull().default('pending'),
  totalRows: integer('total_rows').notNull().default(0),
  validRows: integer('valid_rows').notNull().default(0),
  invalidRows: integer('invalid_rows').notNull().default(0),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});

/**
 * Tabela de alto volume, populada via COPY.
 * Sem índices secundários por enquanto: eles entram na fase de otimização,
 * com EXPLAIN ANALYZE antes/depois.
 */
export const transactions = pgTable('transactions', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  importId: uuid('import_id')
    .notNull()
    .references(() => imports.id, { onDelete: 'cascade' }),
  /** Posição da linha de dados no arquivo (1 = primeira linha após o cabeçalho). */
  rowNumber: integer('row_number').notNull(),
  externalId: varchar('external_id', { length: 64 }).notNull(),
  occurredOn: date('occurred_on', { mode: 'string' }).notNull(),
  description: text('description').notNull(),
  amountCents: bigint('amount_cents', { mode: 'number' }).notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  category: varchar('category', { length: 64 }),
});

export type ImportRow = typeof imports.$inferSelect;
export type NewImportRow = typeof imports.$inferInsert;

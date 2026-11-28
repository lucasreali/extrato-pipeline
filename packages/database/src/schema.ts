import { IMPORT_STATUSES } from '@extrato/domain';
import {
  bigint,
  char,
  date,
  integer,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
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
  /** Valor em centavos de real. Para BRL é igual a `amount_cents`. */
  amountBrlCents: bigint('amount_brl_cents', { mode: 'number' }).notNull(),
  /** PTAX de venda usada na conversão (reais por unidade). Nulo para BRL. */
  ptaxRate: numeric('ptax_rate', { precision: 18, scale: 8 }),
  /** Dia da cotação usada; difere de `occurred_on` em fins de semana e feriados. */
  ptaxQuotedOn: date('ptax_quoted_on', { mode: 'string' }),
});

/**
 * Cache persistente da PTAX: "a cotação aplicável em `reference_date` é a publicada em
 * `quoted_on`". Cotações de fechamento não mudam depois de publicadas, então o cache
 * nunca precisa ser invalidado e é compartilhado por todos os workers.
 */
export const ptaxRates = pgTable(
  'ptax_rates',
  {
    currency: char('currency', { length: 3 }).notNull(),
    referenceDate: date('reference_date', { mode: 'string' }).notNull(),
    quotedOn: date('quoted_on', { mode: 'string' }).notNull(),
    buyRate: numeric('buy_rate', { precision: 18, scale: 8 }).notNull(),
    sellRate: numeric('sell_rate', { precision: 18, scale: 8 }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.currency, table.referenceDate] })],
);

export type ImportRow = typeof imports.$inferSelect;
export type NewImportRow = typeof imports.$inferInsert;

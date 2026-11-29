import { IMPORT_STATUSES } from '@extrato/domain';
import { sql } from 'drizzle-orm';
import {
  bigint,
  char,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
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
  /** Quantas vezes o processamento foi iniciado (1 + retentativas). */
  attempts: integer('attempts').notNull().default(0),
  /**
   * Token de fencing da tentativa atual: o checkpoint só é gravado se o token ainda
   * for o da tentativa. Uma entrega duplicada que assuma a importação invalida a anterior.
   */
  processingToken: uuid('processing_token'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});

/**
 * Tabela de alto volume, populada via COPY.
 *
 * Um único índice secundário, (import_id): toda consulta é por importação. Medido com
 * EXPLAIN ANALYZE em docs/explain/ (scripts/explain-report.mts): um índice de cobertura
 * com INCLUDE seria 10x maior e quase não ganharia tempo, porque o custo passa a ser a
 * agregação. Índices encarecem cada COPY, então só entra o que se paga.
 */
export const transactions = pgTable(
  'transactions',
  {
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
  },
  // Também atende o ON DELETE CASCADE de imports, que sem ele varreria a tabela inteira.
  (table) => [index('transactions_import_id_idx').on(table.importId)],
);

/**
 * Resumo pré-calculado de uma importação concluída: uma linha por mês × categoria × moeda.
 * Calculado uma vez, na mesma transação que marca a importação como `completed` (que é
 * imutável dali em diante). Os relatórios leem daqui (~1.500 linhas) em vez de agregar
 * milhões de transações a cada chamada.
 *
 * Créditos e débitos ficam separados porque são somáveis entre linhas: o total de créditos
 * por mês sai da soma das linhas daquele mês, o que não seria possível só com o saldo.
 */
export const importSummaryLines = pgTable(
  'import_summary_lines',
  {
    importId: uuid('import_id')
      .notNull()
      .references(() => imports.id, { onDelete: 'cascade' }),
    month: date('month', { mode: 'string' }).notNull(),
    category: varchar('category', { length: 64 }),
    currency: char('currency', { length: 3 }).notNull(),
    transactions: integer('transactions').notNull(),
    creditsBrlCents: bigint('credits_brl_cents', { mode: 'number' }).notNull(),
    debitsBrlCents: bigint('debits_brl_cents', { mode: 'number' }).notNull(),
    netOriginalCents: bigint('net_original_cents', { mode: 'number' }).notNull(),
  },
  // NULLS NOT DISTINCT: categoria nula é uma categoria ("sem categoria"), não um valor desconhecido.
  (table) => [
    unique('import_summary_lines_key')
      .on(table.importId, table.month, table.category, table.currency)
      .nullsNotDistinct(),
  ],
);

/** Uma linha por campo inválido: uma linha do CSV com 3 problemas gera 3 registros. */
export const importErrors = pgTable(
  'import_errors',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    importId: uuid('import_id')
      .notNull()
      .references(() => imports.id, { onDelete: 'cascade' }),
    rowNumber: integer('row_number').notNull(),
    field: varchar('field', { length: 32 }).notNull(),
    value: text('value').notNull(),
    reason: text('reason').notNull(),
  },
  // Paginação por cursor (keyset) do relatório de erros de uma importação.
  (table) => [index('import_errors_import_id_id_idx').on(table.importId, table.id)],
);

export type ImportErrorRow = typeof importErrors.$inferSelect;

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

/**
 * Outbox transacional: o evento é gravado na mesma transação que a importação. Um relay
 * na api publica os pendentes no RabbitMQ e marca `published_at`. Se o broker estiver fora,
 * o upload continua sendo aceito e o evento sai quando ele voltar. Nada se perde entre
 * "gravei no banco" e "publiquei na fila".
 */
export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    eventType: varchar('event_type', { length: 64 }).notNull(),
    payload: jsonb('payload').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
  },
  // Índice parcial: só os pendentes, que são poucos. É o que o relay consulta a cada ciclo.
  (table) => [index('outbox_events_pending_idx').on(table.id).where(sql`published_at IS NULL`)],
);

export type OutboxEventRow = typeof outboxEvents.$inferSelect;

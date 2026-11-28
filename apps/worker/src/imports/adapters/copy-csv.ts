import { type ImportedTransaction } from '../imported-transaction';

/** Ordem das colunas no COPY; precisa casar com `toCopyCsvLine`. */
export const COPY_TRANSACTIONS_SQL =
  'COPY transactions (import_id, row_number, external_id, occurred_on, description, amount_cents, currency, category) FROM STDIN WITH (FORMAT csv)';

/** Campos de texto vão sempre entre aspas: vírgulas, aspas e quebras de linha ficam seguras. */
function quote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

/**
 * Serializa uma transação como linha CSV do COPY.
 * No formato CSV do Postgres, campo vazio sem aspas é NULL (usado para `category`).
 */
export function toCopyCsvLine(importId: string, transaction: ImportedTransaction): string {
  return [
    importId,
    transaction.rowNumber,
    quote(transaction.externalId),
    transaction.occurredOn,
    quote(transaction.description),
    transaction.amountCents,
    transaction.currency,
    transaction.category === null ? '' : quote(transaction.category),
  ].join(',');
}

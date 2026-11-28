import { type ConvertedTransaction, type RowError } from '../imported-transaction';

/** Ordem das colunas no COPY; precisa casar com `toTransactionCopyLine`. */
export const COPY_TRANSACTIONS_SQL =
  'COPY transactions (import_id, row_number, external_id, occurred_on, description, amount_cents, currency, category, amount_brl_cents, ptax_rate, ptax_quoted_on) FROM STDIN WITH (FORMAT csv)';

export const COPY_IMPORT_ERRORS_SQL =
  'COPY import_errors (import_id, row_number, field, value, reason) FROM STDIN WITH (FORMAT csv)';

/** Valor original guardado no relatório de erros: o suficiente para diagnosticar. */
export const MAX_ERROR_VALUE_LENGTH = 200;

/** Campos de texto vão sempre entre aspas: vírgulas, aspas e quebras de linha ficam seguras. */
function quote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

/** No formato CSV do Postgres, campo vazio sem aspas é NULL. */
function nullable(value: string | null, format: (value: string) => string = String): string {
  return value === null ? '' : format(value);
}

export function toTransactionCopyLine(importId: string, transaction: ConvertedTransaction): string {
  return [
    importId,
    transaction.rowNumber,
    quote(transaction.externalId),
    transaction.occurredOn,
    quote(transaction.description),
    transaction.amountCents,
    transaction.currency,
    nullable(transaction.category, quote),
    transaction.amountBrlCents,
    nullable(transaction.ptaxRate),
    nullable(transaction.ptaxQuotedOn),
  ].join(',');
}

export function toErrorCopyLine(importId: string, error: RowError): string {
  return [
    importId,
    error.rowNumber,
    error.field,
    quote(error.value.slice(0, MAX_ERROR_VALUE_LENGTH)),
    quote(error.reason),
  ].join(',');
}

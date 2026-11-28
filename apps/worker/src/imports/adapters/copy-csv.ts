import { type ConvertedTransaction } from '../imported-transaction';

/** Ordem das colunas no COPY; precisa casar com `toCopyCsvLine`. */
export const COPY_TRANSACTIONS_SQL =
  'COPY transactions (import_id, row_number, external_id, occurred_on, description, amount_cents, currency, category, amount_brl_cents, ptax_rate, ptax_quoted_on) FROM STDIN WITH (FORMAT csv)';

/** Campos de texto vão sempre entre aspas: vírgulas, aspas e quebras de linha ficam seguras. */
function quote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

/** No formato CSV do Postgres, campo vazio sem aspas é NULL. */
function nullable(value: string | null, format: (value: string) => string = String): string {
  return value === null ? '' : format(value);
}

/** Serializa uma transação como linha CSV do COPY. */
export function toCopyCsvLine(importId: string, transaction: ConvertedTransaction): string {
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

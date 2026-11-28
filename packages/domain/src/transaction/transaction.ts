/** Colunas obrigatórias no cabeçalho do CSV de extrato. */
export const REQUIRED_CSV_COLUMNS = [
  'external_id',
  'date',
  'description',
  'amount',
  'currency',
] as const;

/** Colunas opcionais no cabeçalho do CSV de extrato. */
export const OPTIONAL_CSV_COLUMNS = ['category'] as const;

export type TransactionCsvColumn =
  | (typeof REQUIRED_CSV_COLUMNS)[number]
  | (typeof OPTIONAL_CSV_COLUMNS)[number];

/** Linha do CSV como chegou do parser: tudo é texto e qualquer campo pode faltar. */
export type RawTransactionRow = Partial<Record<TransactionCsvColumn, string>>;

/** Transação já validada e normalizada. */
export interface Transaction {
  externalId: string;
  /** Data da transação no formato YYYY-MM-DD. */
  occurredOn: string;
  description: string;
  /** Valor em centavos, na moeda original. Negativo para débitos. */
  amountCents: number;
  /** Código ISO 4217 em maiúsculas (ex.: BRL, USD). */
  currency: string;
  category: string | null;
}

/** Retorna as colunas obrigatórias que não aparecem no cabeçalho. */
export function findMissingColumns(header: readonly string[]): TransactionCsvColumn[] {
  return REQUIRED_CSV_COLUMNS.filter((column) => !header.includes(column));
}

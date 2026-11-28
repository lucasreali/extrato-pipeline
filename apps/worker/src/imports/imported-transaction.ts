import { type Transaction, type TransactionCsvColumn } from '@extrato/domain';

/** Transação validada junto com sua posição no arquivo de origem. */
export interface ImportedTransaction extends Transaction {
  rowNumber: number;
}

/** Transação pronta para gravar: com o valor em reais e a PTAX usada (nula para BRL). */
export interface ConvertedTransaction extends ImportedTransaction {
  amountBrlCents: number;
  ptaxRate: string | null;
  ptaxQuotedOn: string | null;
}

/** Um problema em um campo de uma linha do arquivo. */
export interface RowError {
  rowNumber: number;
  field: TransactionCsvColumn;
  value: string;
  reason: string;
}

export interface ImportCounters {
  totalRows: number;
  validRows: number;
  invalidRows: number;
}

/**
 * Posse de uma tentativa de processamento. `checkpoint` são os contadores já gravados
 * por tentativas anteriores: a nova tentativa retoma dali, sem duplicar linhas.
 */
export interface ImportClaim {
  importId: string;
  token: string;
  attempt: number;
  checkpoint: ImportCounters;
}

/** O que é gravado atomicamente a cada lote. */
export interface ImportBatch {
  transactions: readonly ConvertedTransaction[];
  errors: readonly RowError[];
  /** Contadores acumulados até o fim do lote: viram o novo checkpoint. */
  counters: ImportCounters;
}

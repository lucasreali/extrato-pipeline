import { type Transaction } from '@extrato/domain';

/** Transação validada junto com sua posição no arquivo de origem. */
export interface ImportedTransaction extends Transaction {
  rowNumber: number;
}

export interface ImportCounters {
  totalRows: number;
  validRows: number;
  invalidRows: number;
}

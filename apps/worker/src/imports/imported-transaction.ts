import { type Transaction } from '@extrato/domain';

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

export interface ImportCounters {
  totalRows: number;
  validRows: number;
  invalidRows: number;
}

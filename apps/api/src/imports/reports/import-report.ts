/** Valores em centavos de real. Crédito positivo, débito negativo, saldo = crédito + débito. */
export interface Totals {
  transactions: number;
  creditsBrlCents: number;
  debitsBrlCents: number;
  netBrlCents: number;
}

export interface ImportReport {
  importId: string;
  totals: Totals;
  /** Mês no formato YYYY-MM. */
  byMonth: (Totals & { month: string })[];
  byCategory: (Totals & { category: string | null })[];
  /** `netOriginalCents`: saldo na moeda original, além do convertido. */
  byCurrency: (Totals & { currency: string; netOriginalCents: number })[];
}

export class ReportNotReadyError extends Error {
  constructor(
    readonly importId: string,
    readonly status: string,
  ) {
    super(
      `O relatório da importação ${importId} só fica disponível quando ela termina (status atual: ${status})`,
    );
    this.name = 'ReportNotReadyError';
  }
}

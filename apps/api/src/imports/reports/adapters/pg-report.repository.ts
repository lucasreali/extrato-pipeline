import { type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PG_POOL } from '@extrato/database';
import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { to as copyTo } from 'pg-copy-streams';
import { type ImportReport, type Totals } from '../import-report';
import { ReportRepository } from '../ports/report.repository';
import { csvReportSql, SUMMARY_SQL } from './report-queries';

interface SummaryRow {
  without_month: number;
  without_category: number;
  without_currency: number;
  month: string | null;
  category: string | null;
  currency: string | null;
  transactions: string;
  credits: string;
  debits: string;
  net: string;
  net_original: string;
}

/** int8 e numeric chegam como texto do driver `pg` (para não perder precisão). */
function toSafeInteger(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Valor fora do intervalo seguro de inteiros: ${value}`);
  }
  return parsed;
}

function toTotals(row: SummaryRow): Totals {
  return {
    transactions: toSafeInteger(row.transactions),
    creditsBrlCents: toSafeInteger(row.credits),
    debitsBrlCents: toSafeInteger(row.debits),
    netBrlCents: toSafeInteger(row.net),
  };
}

@Injectable()
export class PgReportRepository extends ReportRepository {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {
    super();
  }

  async getSummary(importId: string): Promise<ImportReport> {
    const { rows } = await this.pool.query<SummaryRow>(SUMMARY_SQL, [importId]);

    const report: ImportReport = {
      importId,
      totals: { transactions: 0, creditsBrlCents: 0, debitsBrlCents: 0, netBrlCents: 0 },
      byMonth: [],
      byCategory: [],
      byCurrency: [],
    };
    for (const row of rows) {
      const totals = toTotals(row);
      if (row.without_month && row.without_category && row.without_currency) {
        report.totals = totals;
      } else if (!row.without_month && row.month) {
        report.byMonth.push({ month: row.month, ...totals });
      } else if (!row.without_category) {
        report.byCategory.push({ category: row.category, ...totals });
      } else if (row.currency) {
        report.byCurrency.push({
          currency: row.currency,
          ...totals,
          netOriginalCents: toSafeInteger(row.net_original),
        });
      }
    }
    return report;
  }

  async streamCsv(importId: string, destination: Writable): Promise<void> {
    const client = await this.pool.connect();
    let failure: Error | undefined;
    try {
      // COPY não aceita parâmetros ($1): o id entra como literal escapado pelo driver.
      // Além disso, ele já chega validado como UUID pelo controller.
      const sql = csvReportSql(client.escapeLiteral(importId));
      await pipeline(client.query(copyTo(sql)), destination);
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
      throw failure;
    } finally {
      // Se o cliente HTTP desconectou no meio, o COPY ficou pela metade: descarta a conexão.
      client.release(failure);
    }
  }
}

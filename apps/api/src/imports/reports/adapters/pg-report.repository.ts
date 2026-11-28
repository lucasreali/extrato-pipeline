import { type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PG_POOL } from '@extrato/database';
import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { to as copyTo } from 'pg-copy-streams';
import { type ImportReport, type Totals } from '../import-report';
import { ReportRepository } from '../ports/report.repository';

/**
 * Uma única passada na tabela calcula os quatro agrupamentos (mês, categoria, moeda e
 * total geral) com GROUPING SETS. GROUPING(col) = 1 indica que a coluna não faz parte
 * do agrupamento daquela linha.
 */
const SUMMARY_SQL = `
  SELECT
    GROUPING(month)    AS without_month,
    GROUPING(category) AS without_category,
    GROUPING(currency) AS without_currency,
    to_char(month, 'YYYY-MM') AS month,
    category,
    currency,
    count(*)                                                           AS transactions,
    coalesce(sum(amount_brl_cents) FILTER (WHERE amount_brl_cents > 0), 0) AS credits,
    coalesce(sum(amount_brl_cents) FILTER (WHERE amount_brl_cents < 0), 0) AS debits,
    coalesce(sum(amount_brl_cents), 0)                                 AS net,
    coalesce(sum(amount_cents), 0)                                     AS net_original
  FROM (
    SELECT date_trunc('month', occurred_on) AS month, category, currency, amount_cents, amount_brl_cents
    FROM transactions
    WHERE import_id = $1
  ) AS t
  GROUP BY GROUPING SETS ((month), (category), (currency), ())
  ORDER BY month NULLS FIRST, category NULLS FIRST, currency NULLS FIRST`;

/** Relatório detalhado para planilha: valores em reais com 2 casas, uma linha por combinação. */
function csvReportSql(importIdLiteral: string): string {
  return `
    COPY (
      SELECT
        to_char(date_trunc('month', occurred_on), 'YYYY-MM') AS month,
        category,
        currency,
        count(*)                               AS transactions,
        round(sum(amount_cents) / 100.0, 2)     AS amount_original,
        round(sum(amount_brl_cents) / 100.0, 2) AS amount_brl
      FROM transactions
      WHERE import_id = ${importIdLiteral}
      GROUP BY 1, 2, 3
      ORDER BY 1, 2 NULLS FIRST, 3
    ) TO STDOUT WITH (FORMAT csv, HEADER)`;
}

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

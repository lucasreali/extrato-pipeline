// SQL dos relatórios num módulo próprio, sem decorators: o script de EXPLAIN
// (scripts/explain-report.mts) importa daqui e mede exatamente o que a api executa.

/**
 * Uma única passada na tabela calcula os quatro agrupamentos (mês, categoria, moeda e
 * total geral) com GROUPING SETS. GROUPING(col) = 1 indica que a coluna não faz parte
 * do agrupamento daquela linha.
 */
export const SUMMARY_SQL = `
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
export function csvReportSql(importIdLiteral: string): string {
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

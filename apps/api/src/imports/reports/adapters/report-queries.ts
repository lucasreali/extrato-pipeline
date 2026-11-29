// SQL dos relatórios. Ambos leem `import_summary_lines`, o resumo pré-calculado pelo worker
// ao concluir a importação (~1.500 linhas), e não os milhões de linhas de `transactions`.

/**
 * Uma passada calcula os quatro agrupamentos (mês, categoria, moeda e total geral) com
 * GROUPING SETS. GROUPING(col) = 1 indica que a coluna não faz parte do agrupamento daquela
 * linha. Créditos e débitos são somáveis entre as linhas do resumo.
 */
export const SUMMARY_SQL = `
  SELECT
    GROUPING(month)    AS without_month,
    GROUPING(category) AS without_category,
    GROUPING(currency) AS without_currency,
    to_char(month, 'YYYY-MM') AS month,
    category,
    currency,
    coalesce(sum(transactions), 0)                         AS transactions,
    coalesce(sum(credits_brl_cents), 0)                    AS credits,
    coalesce(sum(debits_brl_cents), 0)                     AS debits,
    coalesce(sum(credits_brl_cents + debits_brl_cents), 0) AS net,
    coalesce(sum(net_original_cents), 0)                   AS net_original
  FROM import_summary_lines
  WHERE import_id = $1
  GROUP BY GROUPING SETS ((month), (category), (currency), ())
  ORDER BY month NULLS FIRST, category NULLS FIRST, currency NULLS FIRST`;

/** Relatório detalhado para planilha: valores em reais com 2 casas, uma linha por combinação. */
export function csvReportSql(importIdLiteral: string): string {
  return `
    COPY (
      SELECT
        to_char(month, 'YYYY-MM')                                 AS month,
        category,
        currency,
        transactions,
        round(net_original_cents / 100.0, 2)                      AS amount_original,
        round((credits_brl_cents + debits_brl_cents) / 100.0, 2) AS amount_brl
      FROM import_summary_lines
      WHERE import_id = ${importIdLiteral}
      ORDER BY 1, 2 NULLS FIRST, 3
    ) TO STDOUT WITH (FORMAT csv, HEADER)`;
}

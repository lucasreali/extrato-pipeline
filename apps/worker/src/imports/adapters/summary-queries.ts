// SQL do resumo num módulo sem decorators: o script de EXPLAIN
// (scripts/explain-report.mts) importa daqui e mede exatamente o que o worker executa.

/**
 * Agrega as transações de uma importação por mês × categoria × moeda. É a consulta pesada
 * do sistema (lê ~1M de linhas por importação de 1M): roda uma única vez, ao concluir.
 */
export const SUMMARY_AGGREGATION_SQL = `
  SELECT
    $1::uuid                                                                AS import_id,
    date_trunc('month', occurred_on)::date                                  AS month,
    category,
    currency,
    count(*)                                                                AS transactions,
    coalesce(sum(amount_brl_cents) FILTER (WHERE amount_brl_cents > 0), 0) AS credits_brl_cents,
    coalesce(sum(amount_brl_cents) FILTER (WHERE amount_brl_cents < 0), 0) AS debits_brl_cents,
    sum(amount_cents)                                                       AS net_original_cents
  FROM transactions
  WHERE import_id = $1
  GROUP BY 2, 3, 4`;

export const INSERT_SUMMARY_SQL = `
  INSERT INTO import_summary_lines
    (import_id, month, category, currency, transactions, credits_brl_cents, debits_brl_cents, net_original_cents)
  ${SUMMARY_AGGREGATION_SQL}`;

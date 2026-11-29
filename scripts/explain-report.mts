/**
 * Mede a agregação do resumo dos relatórios (a consulta pesada, que o worker roda uma vez ao
 * concluir cada importação) com EXPLAIN (ANALYZE, BUFFERS) em três cenários de índice e grava
 * os planos em docs/explain/.
 *
 * Cada cenário roda numa transação terminada em ROLLBACK: o índice em teste existe só
 * durante a medição e o banco volta ao estado original.
 *
 * Uso: DATABASE_URL=postgres://... node scripts/explain-report.mts [--import-id <uuid>] [--runs 5]
 *      [--out docs/explain] [--set random_page_cost=1.1]
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { SUMMARY_AGGREGATION_SQL } from '../apps/worker/src/imports/adapters/summary-queries.ts';

/** Índices secundários de `transactions` que os cenários removem antes de medir. */
const SECONDARY_INDEXES = ['transactions_import_id_idx', 'transactions_report_covering_idx'];

interface Scenario {
  slug: string;
  title: string;
  setup: string[];
}

const SCENARIOS: Scenario[] = [
  { slug: '1-sem-indice', title: 'Sem índice', setup: [] },
  {
    slug: '2-btree-import-id',
    title: 'B-tree (import_id)',
    setup: ['CREATE INDEX transactions_import_id_idx ON transactions (import_id)'],
  },
  {
    slug: '3-cobertura',
    title: 'Cobertura (import_id, occurred_on) INCLUDE (...)',
    setup: [
      `CREATE INDEX transactions_report_covering_idx ON transactions (import_id, occurred_on)
         INCLUDE (category, currency, amount_cents, amount_brl_cents)`,
    ],
  },
];

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Heap Fetches'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: PlanNode[];
}

interface ExplainResult {
  Plan: PlanNode;
  'Execution Time': number;
}

function findScan(node: PlanNode): PlanNode | undefined {
  if (node['Relation Name'] === 'transactions') return node;
  for (const child of node.Plans ?? []) {
    const found = findScan(child);
    if (found) return found;
  }
  return undefined;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'import-id': { type: 'string' },
      runs: { type: 'string', default: '5' },
      out: { type: 'string', default: path.join('docs', 'explain') },
      /** Parâmetro do planner aplicado na sessão antes de medir, ex.: random_page_cost=1.1 */
      set: { type: 'string', multiple: true },
    },
  });
  const runs = Number(values.runs);
  const client = new pg.Client({
    connectionString:
      process.env.DATABASE_URL ?? 'postgres://extrato:extrato@localhost:5432/extrato',
  });
  await client.connect();

  try {
    const importId =
      values['import-id'] ??
      (
        await client.query<{ id: string }>(
          `SELECT id FROM imports WHERE status = 'completed' ORDER BY total_rows DESC, created_at LIMIT 1 OFFSET 1`,
        )
      ).rows[0]?.id;
    if (!importId) throw new Error('Nenhuma importação concluída encontrada; use --import-id');

    for (const setting of values.set ?? []) {
      const [name = '', value = ''] = setting.split('=');
      if (!/^[a-z_]+$/.test(name) || !/^[\w.]+$/.test(value)) {
        throw new Error(`--set inválido: ${setting}`);
      }
      await client.query(`SET ${name} = ${value}`);
      console.log(`SET ${name} = ${value}`);
    }

    // Estatísticas e mapa de visibilidade em dia: sem isso o planner e o index-only scan
    // trabalham com informação velha logo após uma carga em massa.
    await client.query('VACUUM (ANALYZE) transactions');

    const { rows: sizes } = await client.query<{
      total: string;
      target: string;
      table_size: string;
    }>(
      `SELECT (SELECT count(*) FROM transactions) AS total,
              (SELECT count(*) FROM transactions WHERE import_id = $1) AS target,
              pg_size_pretty(pg_relation_size('transactions')) AS table_size`,
      [importId],
    );
    const info = sizes[0];
    console.log(
      `transactions: ${info?.total} linhas (${info?.table_size}); importação medida: ${info?.target} linhas\n`,
    );

    const outputDir = values.out;
    await mkdir(outputDir, { recursive: true });
    const table: string[] = [
      '| Cenário | Nó de leitura | Execução (mediana) | Buffers lidos | Heap fetches | Tamanho do índice |',
      '| --- | --- | ---: | ---: | ---: | ---: |',
    ];

    for (const scenario of SCENARIOS) {
      await client.query('BEGIN');
      try {
        for (const index of SECONDARY_INDEXES) {
          await client.query(`DROP INDEX IF EXISTS ${index}`);
        }
        for (const statement of scenario.setup) {
          await client.query(statement);
        }
        const { rows: indexSize } = await client.query<{ size: string | null }>(
          `SELECT pg_size_pretty(sum(pg_relation_size(indexrelid))) AS size
             FROM pg_index WHERE indrelid = 'transactions'::regclass AND NOT indisprimary`,
        );

        const explain = `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${SUMMARY_AGGREGATION_SQL}`;
        await client.query(explain, [importId]); // aquece o cache
        const results: ExplainResult[] = [];
        for (let run = 0; run < runs; run++) {
          const { rows } = await client.query<{ 'QUERY PLAN': ExplainResult[] }>(explain, [
            importId,
          ]);
          const result = rows[0]?.['QUERY PLAN'][0];
          if (result) results.push(result);
        }
        const { rows: textPlan } = await client.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN (ANALYZE, BUFFERS) ${SUMMARY_AGGREGATION_SQL}`,
          [importId],
        );

        const last = results.at(-1) as ExplainResult;
        const scan = findScan(last.Plan);
        const buffers = last.Plan['Shared Hit Blocks'] + last.Plan['Shared Read Blocks'];
        const time = median(results.map((result) => result['Execution Time']));
        table.push(
          `| ${scenario.title} | ${scan?.['Node Type'] ?? '?'} | ${time.toFixed(1)} ms | ${buffers.toLocaleString('pt-BR')} | ${scan?.['Heap Fetches'] ?? '-'} | ${indexSize[0]?.size ?? '-'} |`,
        );

        const body = [
          `-- ${scenario.title}`,
          ...scenario.setup.map((statement) => `-- ${statement.replace(/\s+/g, ' ')}`),
          '',
          ...textPlan.map((row) => row['QUERY PLAN']),
          '',
        ].join('\n');
        await writeFile(path.join(outputDir, `report-${scenario.slug}.txt`), body);
      } finally {
        await client.query('ROLLBACK');
      }
    }

    console.log(table.join('\n'));
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});

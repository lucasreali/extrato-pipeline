import { Writable } from 'node:stream';
import {
  createDatabase,
  createPool,
  type Database,
  importSummaryLines,
  imports,
  runMigrations,
} from '@extrato/database';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgReportRepository } from './pg-report.repository';

type NewSummaryLine = typeof importSummaryLines.$inferInsert;

describe('PgReportRepository com PostgreSQL real', () => {
  let container: StartedPostgreSqlContainer;
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let repository: PgReportRepository;
  let importId: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:18-alpine').start();
    pool = createPool(container.getConnectionUri());
    db = createDatabase(pool);
    await runMigrations(db);
    repository = new PgReportRepository(pool);

    const [target, other] = await db
      .insert(imports)
      .values([
        { storageKey: 'a', sizeBytes: 1, status: 'completed' },
        { storageKey: 'b', sizeBytes: 1, status: 'completed' },
      ])
      .returning({ id: imports.id });
    importId = target?.id ?? '';

    // Resumo como o worker grava ao concluir (uma linha por mês × categoria × moeda).
    const line = (overrides: Partial<NewSummaryLine>): NewSummaryLine => ({
      importId,
      month: '2024-03-01',
      category: null,
      currency: 'BRL',
      transactions: 1,
      creditsBrlCents: 0,
      debitsBrlCents: 0,
      netOriginalCents: 0,
      ...overrides,
    });
    await db.insert(importSummaryLines).values([
      line({ category: 'renda', creditsBrlCents: 100_000, netOriginalCents: 100_000 }),
      line({ category: 'alimentação', debitsBrlCents: -2_500, netOriginalCents: -2_500 }),
      line({
        month: '2024-04-01',
        category: 'viagem',
        currency: 'USD',
        debitsBrlCents: -5_000,
        netOriginalCents: -1_000,
      }),
      line({
        month: '2024-04-01',
        currency: 'USD',
        debitsBrlCents: -2_500,
        netOriginalCents: -500,
      }),
      // Outra importação: não pode aparecer no relatório.
      line({ importId: other?.id ?? '', creditsBrlCents: 999_999, netOriginalCents: 999_999 }),
    ]);
  });

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  it('consolida totais, mês, categoria e moeda numa só consulta', async () => {
    const report = await repository.getSummary(importId);

    expect(report.totals).toEqual({
      transactions: 4,
      creditsBrlCents: 100_000,
      debitsBrlCents: -10_000,
      netBrlCents: 90_000,
    });
    expect(report.byMonth).toEqual([
      {
        month: '2024-03',
        transactions: 2,
        creditsBrlCents: 100_000,
        debitsBrlCents: -2_500,
        netBrlCents: 97_500,
      },
      {
        month: '2024-04',
        transactions: 2,
        creditsBrlCents: 0,
        debitsBrlCents: -7_500,
        netBrlCents: -7_500,
      },
    ]);
    expect(report.byCategory.map((row) => [row.category, row.netBrlCents])).toEqual([
      [null, -2_500],
      ['alimentação', -2_500],
      ['renda', 100_000],
      ['viagem', -5_000],
    ]);
    expect(report.byCurrency).toEqual([
      {
        currency: 'BRL',
        transactions: 2,
        creditsBrlCents: 100_000,
        debitsBrlCents: -2_500,
        netBrlCents: 97_500,
        netOriginalCents: 97_500,
      },
      {
        currency: 'USD',
        transactions: 2,
        creditsBrlCents: 0,
        debitsBrlCents: -7_500,
        netBrlCents: -7_500,
        netOriginalCents: -1_500,
      },
    ]);
  });

  it('relatório de importação sem resumo vem zerado', async () => {
    const [empty] = await db
      .insert(imports)
      .values({ storageKey: 'c', sizeBytes: 1 })
      .returning({ id: imports.id });

    const report = await repository.getSummary(empty?.id ?? '');

    expect(report.totals).toEqual({
      transactions: 0,
      creditsBrlCents: 0,
      debitsBrlCents: 0,
      netBrlCents: 0,
    });
    expect(report.byMonth).toEqual([]);
  });

  it('exporta o CSV em stream via COPY TO, com cabeçalho e valores em reais', async () => {
    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk);
        done();
      },
    });

    await repository.streamCsv(importId, sink);

    expect(Buffer.concat(chunks).toString('utf8').trim().split('\n')).toEqual([
      'month,category,currency,transactions,amount_original,amount_brl',
      '2024-03,alimentação,BRL,1,-25.00,-25.00',
      '2024-03,renda,BRL,1,1000.00,1000.00',
      '2024-04,,USD,1,-5.00,-25.00',
      '2024-04,viagem,USD,1,-10.00,-50.00',
    ]);
  });

  it('não é vulnerável a injeção pelo id (mesmo que a validação de UUID falhe)', async () => {
    const sink = new Writable({ write: (_c, _e, done) => done() });

    await expect(repository.streamCsv("x' OR '1'='1", sink)).rejects.toThrow(/uuid/);
  });
});

import { Writable } from 'node:stream';
import {
  createDatabase,
  createPool,
  type Database,
  imports,
  runMigrations,
  transactions,
} from '@extrato/database';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgReportRepository } from './pg-report.repository';

type NewTransaction = typeof transactions.$inferInsert;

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

    const tx = (overrides: Partial<NewTransaction>): NewTransaction => ({
      importId,
      rowNumber: 1,
      externalId: 'TX',
      occurredOn: '2024-03-10',
      description: 'x',
      amountCents: 0,
      currency: 'BRL',
      category: null,
      amountBrlCents: 0,
      ...overrides,
    });
    await db.insert(transactions).values([
      tx({
        occurredOn: '2024-03-05',
        amountCents: 100_000,
        amountBrlCents: 100_000,
        category: 'renda',
      }),
      tx({
        occurredOn: '2024-03-20',
        amountCents: -2_500,
        amountBrlCents: -2_500,
        category: 'alimentação',
      }),
      tx({
        occurredOn: '2024-04-02',
        amountCents: -1_000,
        amountBrlCents: -5_000,
        currency: 'USD',
        category: 'viagem',
      }),
      tx({
        occurredOn: '2024-04-03',
        amountCents: -500,
        amountBrlCents: -2_500,
        currency: 'USD',
        category: null,
      }),
      // Outra importação: não pode aparecer no relatório.
      tx({ importId: other?.id ?? '', amountCents: 999_999, amountBrlCents: 999_999 }),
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

  it('relatório de importação sem transações vem zerado', async () => {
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

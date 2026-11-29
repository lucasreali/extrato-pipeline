import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createDatabase,
  createPool,
  type Database,
  importErrors,
  importSummaryLines,
  imports,
  ptaxRates,
  runMigrations,
  transactions,
} from '@extrato/database';
import { type PtaxQuote } from '@extrato/domain';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { and, asc, eq } from 'drizzle-orm';
import { type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CachedPtaxRateProvider } from '../exchange/adapters/cached-ptax-rate.provider';
import { DrizzlePtaxRateRepository } from '../exchange/adapters/drizzle-ptax-rate.repository';
import { BrlConverter } from '../exchange/brl-converter';
import { Clock } from '../exchange/ports/clock';
import { PtaxQuoteSource, PtaxUnavailableError } from '../exchange/ports/ptax-quote.source';
import { DrizzleImportStatusRepository } from './adapters/drizzle-import-status.repository';
import { LocalImportFileReader } from './adapters/local-import-file.reader';
import { PgCopyImportBatchWriter } from './adapters/pg-copy-import-batch.writer';
import { ImportProcessor } from './import-processor';

/** Fonte PTAX controlada: USD a 5,0 em 01/03/2024 (sexta) e a 5,2 em 04/03 (segunda). */
class StubPtaxSource extends PtaxQuoteSource {
  calls = 0;

  readonly unavailableFor = new Set<string>();

  async fetchClosingQuotes(currency: string): Promise<PtaxQuote[]> {
    this.calls++;
    if (this.unavailableFor.has(currency)) {
      throw new PtaxUnavailableError(`API PTAX fora do ar (${currency})`);
    }
    if (currency !== 'USD') return [];
    return [
      { currency, quotedOn: '2024-03-01', buyRate: '4.99000000', sellRate: '5.00000000' },
      { currency, quotedOn: '2024-03-04', buyRate: '5.19000000', sellRate: '5.20000000' },
    ];
  }
}

const FIRST_ATTEMPT = { isLastAttempt: false };

class FixedClock extends Clock {
  today(): string {
    return '2024-03-05';
  }
}

describe('Pipeline de importação com PostgreSQL real', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  let db: Database;
  let uploadDir: string;
  let processor: ImportProcessor;
  let ptaxSource: StubPtaxSource;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:18-alpine').start();
    pool = createPool(container.getConnectionUri());
    db = createDatabase(pool);
    await runMigrations(db);

    uploadDir = await mkdtemp(path.join(tmpdir(), 'extrato-uploads-'));
    ptaxSource = new StubPtaxSource();
    processor = new ImportProcessor(
      new DrizzleImportStatusRepository(db),
      new PgCopyImportBatchWriter(pool),
      new LocalImportFileReader({ UPLOAD_DIR: uploadDir }),
      new BrlConverter(
        new CachedPtaxRateProvider(
          ptaxSource,
          new DrizzlePtaxRateRepository(db),
          new FixedClock(),
          {
            windowDays: 30,
          },
        ),
      ),
      { COPY_BATCH_SIZE: 3 },
    );
  });

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
    if (uploadDir) {
      await rm(uploadDir, { recursive: true, force: true });
    }
  });

  async function createImport(content: string): Promise<{ id: string; storageKey: string }> {
    const [row] = await db
      .insert(imports)
      .values({ storageKey: 'pending', sizeBytes: Buffer.byteLength(content) })
      .returning({ id: imports.id });
    if (!row) {
      throw new Error('falha ao criar importação');
    }
    const storageKey = `${row.id}.csv`;
    await writeFile(path.join(uploadDir, storageKey), content);
    await db.update(imports).set({ storageKey }).where(eq(imports.id, row.id));
    return { id: row.id, storageKey };
  }

  it('grava as transações via COPY em lotes e atualiza a importação', async () => {
    const content = [
      'external_id,date,description,amount,currency,category',
      'TX-1,2024-03-01,Mercado,-150.75,BRL,alimentação',
      'TX-2,2024-03-01,"Loja ""A"", filial 2",99.90,usd,',
      'TX-3,2024-02-30,Data inválida,1.00,BRL,',
      'TX-4,2024-03-02,"Descrição com',
      'quebra de linha",10,BRL,viagem',
      'TX-5,2024-03-03,Salário,8500.00,BRL,renda',
    ].join('\n');
    const { id, storageKey } = await createImport(content);

    const outcome = await processor.process(
      {
        importId: id,
        storageKey,
        requestedAt: new Date().toISOString(),
      },
      FIRST_ATTEMPT,
    );

    expect(outcome).toEqual({ status: 'completed', totalRows: 5, validRows: 4, invalidRows: 1 });

    const stored = await db
      .select()
      .from(transactions)
      .where(eq(transactions.importId, id))
      .orderBy(asc(transactions.rowNumber));

    expect(stored.map((row) => row.rowNumber)).toEqual([1, 2, 4, 5]);
    expect(stored[0]).toMatchObject({
      amountCents: -15075,
      currency: 'BRL',
      category: 'alimentação',
    });
    expect(stored[1]).toMatchObject({
      description: 'Loja "A", filial 2',
      currency: 'USD',
      category: null,
    });
    expect(stored[2]).toMatchObject({
      description: 'Descrição com\nquebra de linha',
      amountCents: 1000,
    });

    const [importRow] = await db.select().from(imports).where(eq(imports.id, id));
    expect(importRow).toMatchObject({
      status: 'completed',
      totalRows: 5,
      validRows: 4,
      invalidRows: 1,
    });
    expect(importRow?.startedAt).toBeInstanceOf(Date);
    expect(importRow?.finishedAt).toBeInstanceOf(Date);
  });

  it('converte moeda estrangeira pela PTAX e persiste as cotações no cache do Postgres', async () => {
    const content = [
      'external_id,date,description,amount,currency',
      'TX-1,2024-03-01,Sexta,-100.00,USD',
      'TX-2,2024-03-03,Domingo usa a sexta,-100.00,USD',
      'TX-3,2024-03-04,Segunda,-100.00,USD',
      'TX-4,2024-03-05,Hoje: PTAX ainda não fechou,-100.00,USD',
      'TX-5,2024-03-05,BRL não precisa de cotação,-100.00,BRL',
    ].join('\n');
    const { id, storageKey } = await createImport(content);

    const outcome = await processor.process(
      {
        importId: id,
        storageKey,
        requestedAt: new Date().toISOString(),
      },
      FIRST_ATTEMPT,
    );

    expect(outcome).toEqual({ status: 'completed', totalRows: 5, validRows: 4, invalidRows: 1 });
    const stored = await db
      .select({
        rowNumber: transactions.rowNumber,
        amountBrlCents: transactions.amountBrlCents,
        ptaxRate: transactions.ptaxRate,
        ptaxQuotedOn: transactions.ptaxQuotedOn,
      })
      .from(transactions)
      .where(eq(transactions.importId, id))
      .orderBy(asc(transactions.rowNumber));

    expect(stored).toEqual([
      { rowNumber: 1, amountBrlCents: -50_000, ptaxRate: '5.00000000', ptaxQuotedOn: '2024-03-01' },
      { rowNumber: 2, amountBrlCents: -50_000, ptaxRate: '5.00000000', ptaxQuotedOn: '2024-03-01' },
      { rowNumber: 3, amountBrlCents: -52_000, ptaxRate: '5.20000000', ptaxQuotedOn: '2024-03-04' },
      { rowNumber: 5, amountBrlCents: -10_000, ptaxRate: null, ptaxQuotedOn: null },
    ]);

    const [sunday] = await db
      .select()
      .from(ptaxRates)
      .where(and(eq(ptaxRates.currency, 'USD'), eq(ptaxRates.referenceDate, '2024-03-03')));
    expect(sunday).toMatchObject({ quotedOn: '2024-03-01', sellRate: '5.00000000' });
  });

  it('grava um registro por campo inválido em import_errors', async () => {
    const { id, storageKey } = await createImport(
      'external_id,date,description,amount,currency\n,2024-02-30,Ok,abc,BRL\nTX-2,2024-03-01,Ok,1.00,ARS\n',
    );

    await processor.process(
      { importId: id, storageKey, requestedAt: new Date().toISOString() },
      FIRST_ATTEMPT,
    );

    const errors = await db
      .select({
        rowNumber: importErrors.rowNumber,
        field: importErrors.field,
        value: importErrors.value,
      })
      .from(importErrors)
      .where(eq(importErrors.importId, id))
      .orderBy(asc(importErrors.id));
    expect(errors).toEqual([
      { rowNumber: 1, field: 'external_id', value: '' },
      { rowNumber: 1, field: 'date', value: '2024-02-30' },
      { rowNumber: 1, field: 'amount', value: 'abc' },
      { rowNumber: 2, field: 'currency', value: 'ARS' },
    ]);
  });

  it('retoma do checkpoint após falha da API PTAX, sem duplicar linhas', async () => {
    // Lotes de 3: o 1º (BRL) é gravado; o 2º precisa de cotação GBP e a API está fora.
    const content = [
      'external_id,date,description,amount,currency',
      'TX-1,2024-03-01,a,1.00,BRL',
      'TX-2,2024-03-01,b,1.00,BRL',
      'TX-3,2024-03-01,c,1.00,BRL',
      'TX-4,2024-03-01,d,1.00,BRL',
      'TX-5,2024-03-01,e,1.00,GBP',
      'TX-6,2024-03-01,f,1.00,BRL',
      'TX-7,2024-03-01,g,1.00,BRL',
    ].join('\n');
    const { id, storageKey } = await createImport(content);
    const event = { importId: id, storageKey, requestedAt: new Date().toISOString() };
    ptaxSource.unavailableFor.add('GBP');

    await expect(processor.process(event, FIRST_ATTEMPT)).resolves.toMatchObject({
      status: 'retry',
    });
    const [afterFailure] = await db.select().from(imports).where(eq(imports.id, id));
    expect(afterFailure).toMatchObject({ status: 'retrying', totalRows: 3, attempts: 1 });

    ptaxSource.unavailableFor.delete('GBP');
    await expect(processor.process(event, FIRST_ATTEMPT)).resolves.toMatchObject({
      status: 'completed',
      totalRows: 7,
      validRows: 6,
      invalidRows: 1, // GBP: o stub não publica cotação para ela
    });

    const rows = await db
      .select({ rowNumber: transactions.rowNumber })
      .from(transactions)
      .where(eq(transactions.importId, id))
      .orderBy(asc(transactions.rowNumber));
    expect(rows.map((row) => row.rowNumber)).toEqual([1, 2, 3, 4, 6, 7]);
    const [finished] = await db.select().from(imports).where(eq(imports.id, id));
    expect(finished).toMatchObject({ status: 'completed', attempts: 2, processingToken: null });
  });

  it('calcula o resumo dos relatórios na conclusão, na mesma transação', async () => {
    const content = [
      'external_id,date,description,amount,currency,category',
      'TX-1,2024-03-01,Salário,1000.00,BRL,renda',
      'TX-2,2024-03-15,Mercado,-25.00,BRL,',
      'TX-3,2024-03-20,Mercado,-75.00,BRL,',
      'TX-4,2024-03-04,Hotel,-100.00,USD,viagem',
    ].join('\n');
    const { id, storageKey } = await createImport(content);

    await processor.process(
      { importId: id, storageKey, requestedAt: new Date().toISOString() },
      FIRST_ATTEMPT,
    );

    const lines = await db
      .select()
      .from(importSummaryLines)
      .where(eq(importSummaryLines.importId, id))
      .orderBy(asc(importSummaryLines.currency), asc(importSummaryLines.category));
    expect(lines).toEqual([
      // Categoria nula agrupada como "sem categoria": TX-2 e TX-3 numa linha só.
      expect.objectContaining({
        month: '2024-03-01',
        category: 'renda',
        currency: 'BRL',
        transactions: 1,
        creditsBrlCents: 100_000,
        debitsBrlCents: 0,
      }),
      expect.objectContaining({
        month: '2024-03-01',
        category: null,
        currency: 'BRL',
        transactions: 2,
        creditsBrlCents: 0,
        debitsBrlCents: -10_000,
      }),
      expect.objectContaining({
        month: '2024-03-01',
        category: 'viagem',
        currency: 'USD',
        transactions: 1,
        debitsBrlCents: -52_000,
        netOriginalCents: -10_000,
      }),
    ]);
  });

  it('marca a importação como falha quando o cabeçalho é inválido', async () => {
    const { id, storageKey } = await createImport('foo,bar\n1,2\n');

    const outcome = await processor.process(
      {
        importId: id,
        storageKey,
        requestedAt: new Date().toISOString(),
      },
      FIRST_ATTEMPT,
    );

    expect(outcome.status).toBe('failed');
    const [importRow] = await db.select().from(imports).where(eq(imports.id, id));
    expect(importRow?.status).toBe('failed');
    expect(importRow?.errorMessage).toContain('colunas obrigatórias ausentes');
  });

  it('não processa de novo uma importação já concluída (evento reentregue)', async () => {
    const { id, storageKey } = await createImport(
      'external_id,date,description,amount,currency\nTX-1,2024-03-01,Ok,1.00,BRL\n',
    );
    const event = { importId: id, storageKey, requestedAt: new Date().toISOString() };

    await processor.process(event, FIRST_ATTEMPT);
    await expect(processor.process(event, FIRST_ATTEMPT)).resolves.toEqual({
      status: 'skipped',
      reason: 'already-finished',
    });

    const stored = await db.select().from(transactions).where(eq(transactions.importId, id));
    expect(stored).toHaveLength(1);
  });
});

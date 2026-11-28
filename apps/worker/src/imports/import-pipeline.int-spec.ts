import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createDatabase,
  createPool,
  type Database,
  imports,
  runMigrations,
  transactions,
} from '@extrato/database';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { asc, eq } from 'drizzle-orm';
import { type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleImportStatusRepository } from './adapters/drizzle-import-status.repository';
import { LocalImportFileReader } from './adapters/local-import-file.reader';
import { PgCopyTransactionWriter } from './adapters/pg-copy-transaction.writer';
import { ImportProcessor } from './import-processor';

describe('Pipeline de importação com PostgreSQL real', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  let db: Database;
  let uploadDir: string;
  let processor: ImportProcessor;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:18-alpine').start();
    pool = createPool(container.getConnectionUri());
    db = createDatabase(pool);
    await runMigrations(db);

    uploadDir = await mkdtemp(path.join(tmpdir(), 'extrato-uploads-'));
    processor = new ImportProcessor(
      new DrizzleImportStatusRepository(db),
      new PgCopyTransactionWriter(pool),
      new LocalImportFileReader({ UPLOAD_DIR: uploadDir }),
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
      'quebra de linha",10,EUR,viagem',
      'TX-5,2024-03-03,Salário,8500.00,BRL,renda',
    ].join('\n');
    const { id, storageKey } = await createImport(content);

    const outcome = await processor.process({
      importId: id,
      storageKey,
      requestedAt: new Date().toISOString(),
    });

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

  it('marca a importação como falha quando o cabeçalho é inválido', async () => {
    const { id, storageKey } = await createImport('foo,bar\n1,2\n');

    const outcome = await processor.process({
      importId: id,
      storageKey,
      requestedAt: new Date().toISOString(),
    });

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

    await processor.process(event);
    await expect(processor.process(event)).resolves.toEqual({ status: 'skipped' });

    const stored = await db.select().from(transactions).where(eq(transactions.importId, id));
    expect(stored).toHaveLength(1);
  });
});

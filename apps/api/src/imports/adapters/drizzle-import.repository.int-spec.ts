import {
  createDatabase,
  createPool,
  type Database,
  importErrors,
  outboxEvents,
  runMigrations,
} from '@extrato/database';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleImportRepository } from './drizzle-import.repository';

const EVENT = { eventType: 'import.requested', payload: { teste: true } };

describe('DrizzleImportRepository com PostgreSQL real', () => {
  let container: StartedPostgreSqlContainer;
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let repository: DrizzleImportRepository;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:18-alpine').start();
    pool = createPool(container.getConnectionUri());
    db = createDatabase(pool);
    await runMigrations(db);
    repository = new DrizzleImportRepository(db);
  });

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  it('cria a importação sem expor storage_key nem token de fencing', async () => {
    const created = await repository.createWithEvent(
      {
        id: crypto.randomUUID(),
        storageKey: 'segredo.csv',
        originalFilename: 'extrato.csv',
        sizeBytes: 10,
      },
      EVENT,
    );

    expect(created).toMatchObject({
      status: 'pending',
      attempts: 0,
      originalFilename: 'extrato.csv',
    });
    expect(created).not.toHaveProperty('storageKey');
    expect(created).not.toHaveProperty('processingToken');
  });

  it('grava a importação e o evento do outbox na mesma transação', async () => {
    const id = crypto.randomUUID();
    await repository.createWithEvent(
      { id, storageKey: 'k', originalFilename: null, sizeBytes: 1 },
      { eventType: 'import.requested', payload: { importId: id } },
    );

    const events = await db.select().from(outboxEvents);
    expect(
      events.filter((event) => (event.payload as { importId?: string }).importId === id),
    ).toEqual([
      expect.objectContaining({ eventType: 'import.requested', publishedAt: null, attempts: 0 }),
    ]);
  });

  it('não grava o evento se a importação falhar (rollback dos dois)', async () => {
    const id = crypto.randomUUID();
    await repository.createWithEvent(
      { id, storageKey: 'k', originalFilename: null, sizeBytes: 1 },
      EVENT,
    );
    const before = await db.select().from(outboxEvents);

    // Mesmo id de novo: viola a chave primária de imports.
    await expect(
      repository.createWithEvent(
        { id, storageKey: 'k', originalFilename: null, sizeBytes: 1 },
        EVENT,
      ),
    ).rejects.toThrow();

    expect(await db.select().from(outboxEvents)).toHaveLength(before.length);
  });

  it('pagina os erros por cursor, sem repetir nem pular, isolando por importação', async () => {
    const [target, other] = await Promise.all(
      ['a', 'b'].map((name) =>
        repository.createWithEvent(
          {
            id: crypto.randomUUID(),
            storageKey: name,
            originalFilename: null,
            sizeBytes: 1,
          },
          EVENT,
        ),
      ),
    );
    const errorRow = (importId: string, rowNumber: number) => ({
      importId,
      rowNumber,
      field: 'amount',
      value: `v${rowNumber}`,
      reason: 'valor inválido',
    });
    await db
      .insert(importErrors)
      .values([
        ...Array.from({ length: 5 }, (_, i) => errorRow(target?.id ?? '', i + 1)),
        errorRow(other?.id ?? '', 99),
      ]);

    const seen: number[] = [];
    let cursor = 0;
    for (let page = 0; page < 10; page++) {
      const result = await repository.findErrors(target?.id ?? '', { afterId: cursor, limit: 2 });
      seen.push(...result.items.map((item) => item.rowNumber));
      if (!result.nextCursor) break;
      cursor = Number(result.nextCursor);
    }

    expect(seen).toEqual([1, 2, 3, 4, 5]);
  });

  it('última página exata não aponta para uma página vazia', async () => {
    const created = await repository.createWithEvent(
      {
        id: crypto.randomUUID(),
        storageKey: 'c',
        originalFilename: null,
        sizeBytes: 1,
      },
      EVENT,
    );
    await db.insert(importErrors).values(
      [1, 2].map((rowNumber) => ({
        importId: created.id,
        rowNumber,
        field: 'date',
        value: 'x',
        reason: 'r',
      })),
    );

    const page = await repository.findErrors(created.id, { afterId: 0, limit: 2 });

    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBeNull();
  });
});

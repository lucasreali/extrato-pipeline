import {
  createDatabase,
  createPool,
  type Database,
  outboxEvents,
  runMigrations,
} from '@extrato/database';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { asc } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DrizzleOutboxStore } from './drizzle-outbox.store';

describe('DrizzleOutboxStore com PostgreSQL real', () => {
  let container: StartedPostgreSqlContainer;
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let store: DrizzleOutboxStore;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:18-alpine').start();
    pool = createPool(container.getConnectionUri(), { max: 10 });
    db = createDatabase(pool);
    await runMigrations(db);
    store = new DrizzleOutboxStore(db);
  });

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  beforeEach(async () => {
    await db.delete(outboxEvents);
  });

  async function enqueue(count: number): Promise<void> {
    await db.insert(outboxEvents).values(
      Array.from({ length: count }, (_, n) => ({
        eventType: 'import.requested',
        payload: { n },
      })),
    );
  }

  it('publica em ordem e marca published_at', async () => {
    await enqueue(3);
    const sent: unknown[] = [];

    const result = await store.publishPending(10, async (event) => {
      sent.push(event.payload);
    });

    expect(result).toEqual({ published: 3, failed: false });
    expect(sent).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }]);
    const rows = await db.select().from(outboxEvents);
    expect(rows.every((row) => row.publishedAt instanceof Date && row.attempts === 1)).toBe(true);
  });

  it('registra a falha no evento e para, mantendo-o pendente', async () => {
    await enqueue(3);

    const result = await store.publishPending(10, async (event) => {
      if ((event.payload as { n: number }).n === 1) throw new Error('broker fora');
    });

    expect(result).toEqual({ published: 1, failed: true });
    const rows = await db.select().from(outboxEvents).orderBy(asc(outboxEvents.id));
    expect(rows.map((row) => [row.publishedAt !== null, row.attempts, row.lastError])).toEqual([
      [true, 1, null],
      [false, 1, 'Error: broker fora'],
      [false, 0, null],
    ]);
  });

  it('dois relays concorrentes (réplicas da api) publicam cada evento exatamente uma vez', async () => {
    await enqueue(200);
    const publishedBy = new Map<number, string[]>();
    const relay = (name: string) => async () => {
      for (;;) {
        const result = await store.publishPending(10, async (event) => {
          // Publicação lenta: força as duas réplicas a trabalharem ao mesmo tempo.
          await new Promise((resolve) => setTimeout(resolve, 1));
          publishedBy.set(event.id, [...(publishedBy.get(event.id) ?? []), name]);
        });
        if (result.published === 0) return;
      }
    };

    await Promise.all([relay('A')(), relay('B')()]);

    expect(publishedBy.size).toBe(200);
    expect([...publishedBy.values()].every((names) => names.length === 1)).toBe(true);
    const byReplica = [...publishedBy.values()].flat();
    // SKIP LOCKED: as duas trabalharam, cada uma em eventos diferentes.
    expect(byReplica.filter((name) => name === 'A').length).toBeGreaterThan(0);
    expect(byReplica.filter((name) => name === 'B').length).toBeGreaterThan(0);
  });
});

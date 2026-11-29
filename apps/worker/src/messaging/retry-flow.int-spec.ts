import 'reflect-metadata';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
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
import { IMPORT_REQUESTED_PATTERN } from '@extrato/domain';
import { type INestMicroservice } from '@nestjs/common';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, type StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import { type Channel, type ChannelModel, connect } from 'amqplib';
import { eq } from 'drizzle-orm';
import { type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerConfig } from '../config/worker.config';
import { createWorkerApp } from '../create-worker-app';
import { DrizzleImportReplayRepository } from '../imports/adapters/drizzle-import-replay.repository';
import { DeadLetterReplayer } from './dead-letter-replayer';
import { RETRY_COUNT_HEADER } from './import-message.router';
import { buildImportQueueTopology } from './import-queue-topology';

/**
 * Fluxo completo com RabbitMQ e Postgres reais e o worker Nest de verdade.
 * A API PTAX é um servidor HTTP local que responde 503 quantas vezes mandarmos.
 */
class FakePtaxApi {
  /** Moeda -> quantas requisições ainda devem falhar (Infinity = sempre). */
  readonly failuresLeft = new Map<string, number>();
  requests = 0;
  private server?: Server;

  async start(): Promise<string> {
    const server = createServer((request, response) => {
      this.requests++;
      const url = decodeURIComponent(request.url ?? '');
      const currency = /@moeda='([A-Z]{3})'/.exec(url)?.[1] ?? '';
      const left = this.failuresLeft.get(currency) ?? 0;
      if (left > 0) {
        this.failuresLeft.set(currency, left - 1);
        response.writeHead(503).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          value: [
            {
              cotacaoCompra: 4.99,
              cotacaoVenda: 5.0,
              dataHoraCotacao: '2024-03-01 13:00:00.000',
              tipoBoletim: 'Fechamento',
            },
          ],
        }),
      );
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise((resolve) => this.server?.close(resolve));
  }
}

const QUEUE = 'imports';

describe('Retry e DLQ com RabbitMQ real', () => {
  let postgres: StartedPostgreSqlContainer;
  let rabbit: StartedRabbitMQContainer;
  let pool: Pool;
  let db: Database;
  let uploadDir: string;
  let ptaxApi: FakePtaxApi;
  let worker: INestMicroservice;
  let amqp: ChannelModel;
  let channel: Channel;

  beforeAll(async () => {
    [postgres, rabbit] = await Promise.all([
      new PostgreSqlContainer('postgres:18-alpine').start(),
      new RabbitMQContainer('rabbitmq:4-alpine').start(),
    ]);
    pool = createPool(postgres.getConnectionUri());
    db = createDatabase(pool);
    await runMigrations(db);

    uploadDir = await mkdtemp(path.join(tmpdir(), 'extrato-retry-'));
    ptaxApi = new FakePtaxApi();
    const ptaxUrl = await ptaxApi.start();

    worker = await createWorkerApp(
      loadWorkerConfig({
        DATABASE_URL: postgres.getConnectionUri(),
        RABBITMQ_URL: rabbit.getAmqpUrl(),
        IMPORTS_QUEUE: QUEUE,
        UPLOAD_DIR: uploadDir,
        COPY_BATCH_SIZE: '2',
        PTAX_BASE_URL: ptaxUrl,
        // Uma chamada HTTP por tentativa de processamento: o retry testado é o da fila.
        PTAX_MAX_ATTEMPTS: '1',
        PTAX_TIMEOUT_MS: '2000',
        IMPORT_RETRY_DELAYS_MS: '200,400',
      }),
    );
    await worker.listen();

    amqp = await connect(rabbit.getAmqpUrl());
    channel = await amqp.createChannel();
  });

  afterAll(async () => {
    await channel?.close();
    await amqp?.close();
    await worker?.close();
    await ptaxApi?.stop();
    await pool?.end();
    await Promise.all([postgres?.stop(), rabbit?.stop()]);
    if (uploadDir) await rm(uploadDir, { recursive: true, force: true });
  });

  async function createImport(rows: string[]): Promise<string> {
    const [created] = await db
      .insert(imports)
      .values({ storageKey: 'pending', sizeBytes: 1 })
      .returning({ id: imports.id });
    const id = created?.id ?? '';
    const content = ['external_id,date,description,amount,currency', ...rows].join('\n');
    await writeFile(path.join(uploadDir, `${id}.csv`), content);
    await db
      .update(imports)
      .set({ storageKey: `${id}.csv` })
      .where(eq(imports.id, id));
    return id;
  }

  /** Publica no formato que o ClientProxy do Nest usa: { pattern, data }. */
  function publish(data: unknown): void {
    channel.sendToQueue(
      QUEUE,
      Buffer.from(JSON.stringify({ pattern: IMPORT_REQUESTED_PATTERN, data })),
      {
        persistent: true,
      },
    );
  }

  async function waitForFinalStatus(importId: string) {
    for (let elapsed = 0; elapsed < 30_000; elapsed += 100) {
      const [row] = await db.select().from(imports).where(eq(imports.id, importId));
      if (row && (row.status === 'completed' || row.status === 'failed')) return row;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Importação ${importId} não terminou a tempo`);
  }

  async function waitForDeadLetter() {
    for (let elapsed = 0; elapsed < 10_000; elapsed += 100) {
      const message = await channel.get(`${QUEUE}.dlq`, { noAck: true });
      if (message) return message;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('Nenhuma mensagem chegou à DLQ');
  }

  it('API PTAX falha 2 vezes: a mensagem passa pelas filas de retry e a importação conclui sem duplicar', async () => {
    ptaxApi.failuresLeft.set('USD', 2);
    const id = await createImport([
      'TX-1,2024-03-01,a,1.00,BRL',
      'TX-2,2024-03-01,b,1.00,BRL',
      'TX-3,2024-03-01,c,10.00,USD',
      'TX-4,2024-03-01,d,1.00,BRL',
    ]);

    publish({ importId: id, storageKey: `${id}.csv`, requestedAt: new Date().toISOString() });
    const finished = await waitForFinalStatus(id);

    expect(finished).toMatchObject({
      status: 'completed',
      attempts: 3,
      totalRows: 4,
      validRows: 4,
    });
    const stored = await db.select().from(transactions).where(eq(transactions.importId, id));
    expect(stored.map((row) => row.rowNumber).sort()).toEqual([1, 2, 3, 4]);
    expect(stored.find((row) => row.currency === 'USD')?.amountBrlCents).toBe(5_000);
  });

  it('API PTAX fora do ar de vez: esgota as retentativas, falha a importação e vai para a DLQ', async () => {
    ptaxApi.failuresLeft.set('CHF', Number.POSITIVE_INFINITY);
    const id = await createImport(['TX-1,2024-03-01,a,1.00,CHF']);

    publish({ importId: id, storageKey: `${id}.csv`, requestedAt: new Date().toISOString() });
    const finished = await waitForFinalStatus(id);

    expect(finished).toMatchObject({ status: 'failed', attempts: 3 });
    expect(finished.errorMessage).toContain('API PTAX indisponível');

    const deadLetter = await waitForDeadLetter();
    expect(JSON.parse(deadLetter.content.toString())).toMatchObject({ data: { importId: id } });
    expect(deadLetter.properties.headers).toMatchObject({ [RETRY_COUNT_HEADER]: 2 });
    expect(String(deadLetter.properties.headers?.['x-dead-letter-reason'])).toContain('CHF');
  });

  it('reprocessa a DLQ depois que a API volta, retomando do checkpoint sem duplicar', async () => {
    ptaxApi.failuresLeft.set('GBP', Number.POSITIVE_INFINITY);
    // Lotes de 2: o 1º lote (BRL) é gravado; o 2º precisa de GBP e falha em todas as tentativas.
    const id = await createImport([
      'TX-1,2024-03-01,a,1.00,BRL',
      'TX-2,2024-03-01,b,1.00,BRL',
      'TX-3,2024-03-01,c,10.00,GBP',
      'TX-4,2024-03-01,d,1.00,BRL',
    ]);
    publish({ importId: id, storageKey: `${id}.csv`, requestedAt: new Date().toISOString() });

    const failed = await waitForFinalStatus(id);
    expect(failed).toMatchObject({ status: 'failed', attempts: 3, totalRows: 2 });
    for (let elapsed = 0; elapsed < 10_000; elapsed += 100) {
      if ((await channel.checkQueue(`${QUEUE}.dlq`)).messageCount > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // A API volta; o operador roda o comando de reprocessamento.
    ptaxApi.failuresLeft.set('GBP', 0);
    const confirmChannel = await amqp.createConfirmChannel();
    const replayer = new DeadLetterReplayer(
      confirmChannel,
      new DrizzleImportReplayRepository(db),
      buildImportQueueTopology(QUEUE, [200, 400]),
    );
    const report = await replayer.replay({ dryRun: false, importId: id });
    await confirmChannel.close();

    expect(report).toEqual([expect.objectContaining({ importId: id, outcome: 'reprocessada' })]);
    const finished = await waitForFinalStatus(id);
    expect(finished).toMatchObject({
      status: 'completed',
      attempts: 4,
      totalRows: 4,
      validRows: 4,
    });
    const stored = await db.select().from(transactions).where(eq(transactions.importId, id));
    expect(stored.map((row) => row.rowNumber).sort()).toEqual([1, 2, 3, 4]);
    expect((await channel.checkQueue(`${QUEUE}.dlq`)).messageCount).toBe(0);
  });

  it('mensagem com payload inválido vai direto para a DLQ', async () => {
    publish({ importId: 'não-é-uuid' });

    const deadLetter = await waitForDeadLetter();

    expect(String(deadLetter.properties.headers?.['x-dead-letter-reason'])).toContain(
      'payload inválido',
    );
  });
});

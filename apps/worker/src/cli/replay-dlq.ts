/**
 * Reprocessa mensagens da DLQ de importações.
 *
 *   docker compose run --rm --no-deps worker node dist/cli/replay-dlq.js [--dry-run]
 *     [--limit N] [--import-id <uuid>]
 *
 * Use depois de resolver a causa da falha (ex.: a API do Banco Central voltou).
 */
import { parseArgs } from 'node:util';
import { createDatabase, createPool } from '@extrato/database';
import { connect } from 'amqplib';
import { loadWorkerConfig } from '../config/worker.config';
import { DrizzleImportReplayRepository } from '../imports/adapters/drizzle-import-replay.repository';
import { DeadLetterReplayer } from '../messaging/dead-letter-replayer';
import { buildImportQueueTopology } from '../messaging/import-queue-topology';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      limit: { type: 'string' },
      'import-id': { type: 'string' },
    },
  });
  const config = loadWorkerConfig();
  const topology = buildImportQueueTopology(config.IMPORTS_QUEUE, config.IMPORT_RETRY_DELAYS_MS);

  const pool = createPool(config.DATABASE_URL, { max: 2 });
  const connection = await connect(config.RABBITMQ_URL);
  try {
    const channel = await connection.createConfirmChannel();
    const replayer = new DeadLetterReplayer(
      channel,
      new DrizzleImportReplayRepository(createDatabase(pool)),
      topology,
    );
    const report = await replayer.replay({
      dryRun: values['dry-run'],
      ...(values.limit ? { limit: Number(values.limit) } : {}),
      ...(values['import-id'] ? { importId: values['import-id'] } : {}),
    });

    if (report.length === 0) {
      console.log(`Nenhuma mensagem em ${topology.deadLetter.name}.`);
    }
    for (const entry of report) {
      console.log(`${entry.importId ?? '(sem id)'}  ${entry.outcome}  [motivo: ${entry.reason}]`);
    }
    await channel.close();
  } finally {
    await connection.close();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('Falha ao reprocessar a DLQ:', error);
  process.exit(1);
});

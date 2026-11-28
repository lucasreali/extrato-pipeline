import { Module } from '@nestjs/common';
import { WORKER_CONFIG, type WorkerConfig } from '../config/worker.config';
import { ExchangeModule } from '../exchange/exchange.module';
import { ImportMessageRouter } from '../messaging/import-message.router';
import { IMPORT_QUEUE_TOPOLOGY } from '../messaging/import-messaging.tokens';
import { buildImportQueueTopology } from '../messaging/import-queue-topology';
import { DrizzleImportStatusRepository } from './adapters/drizzle-import-status.repository';
import { LocalImportFileReader } from './adapters/local-import-file.reader';
import { PgCopyImportBatchWriter } from './adapters/pg-copy-import-batch.writer';
import { ImportProcessor } from './import-processor';
import { ImportRequestedConsumer } from './import-requested.consumer';
import { ImportBatchWriter } from './ports/import-batch.writer';
import { ImportFileReader } from './ports/import-file.reader';
import { ImportStatusRepository } from './ports/import-status.repository';

@Module({
  imports: [ExchangeModule],
  controllers: [ImportRequestedConsumer],
  providers: [
    ImportProcessor,
    ImportMessageRouter,
    {
      provide: IMPORT_QUEUE_TOPOLOGY,
      inject: [WORKER_CONFIG],
      useFactory: (config: WorkerConfig) =>
        buildImportQueueTopology(config.IMPORTS_QUEUE, config.IMPORT_RETRY_DELAYS_MS),
    },
    { provide: ImportStatusRepository, useClass: DrizzleImportStatusRepository },
    { provide: ImportBatchWriter, useClass: PgCopyImportBatchWriter },
    { provide: ImportFileReader, useClass: LocalImportFileReader },
  ],
})
export class ImportsModule {}

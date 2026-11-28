import { Module } from '@nestjs/common';
import { ExchangeModule } from '../exchange/exchange.module';
import { DrizzleImportStatusRepository } from './adapters/drizzle-import-status.repository';
import { LocalImportFileReader } from './adapters/local-import-file.reader';
import { PgCopyTransactionWriter } from './adapters/pg-copy-transaction.writer';
import { ImportProcessor } from './import-processor';
import { ImportRequestedConsumer } from './import-requested.consumer';
import { ImportFileReader } from './ports/import-file.reader';
import { ImportStatusRepository } from './ports/import-status.repository';
import { TransactionBatchWriter } from './ports/transaction-batch.writer';

@Module({
  imports: [ExchangeModule],
  controllers: [ImportRequestedConsumer],
  providers: [
    ImportProcessor,
    { provide: ImportStatusRepository, useClass: DrizzleImportStatusRepository },
    { provide: TransactionBatchWriter, useClass: PgCopyTransactionWriter },
    { provide: ImportFileReader, useClass: LocalImportFileReader },
  ],
})
export class ImportsModule {}

import { pipeline } from 'node:stream/promises';
import {
  findMissingColumns,
  type ImportRequestedEvent,
  type RawTransactionRow,
  validateTransactionRow,
} from '@extrato/domain';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { parse } from 'csv-parse';
import { WORKER_CONFIG, type WorkerConfig } from '../config/worker.config';
import { BrlConverter } from '../exchange/brl-converter';
import { type ImportCounters, type ImportedTransaction } from './imported-transaction';
import { ImportFileReader } from './ports/import-file.reader';
import { ImportStatusRepository } from './ports/import-status.repository';
import { TransactionBatchWriter } from './ports/transaction-batch.writer';

export type ImportOutcome =
  | ({ status: 'completed' } & ImportCounters)
  | ({ status: 'failed'; errorMessage: string } & ImportCounters)
  | { status: 'skipped' };

/**
 * Processa um arquivo de importação de ponta a ponta, em stream:
 * arquivo -> csv-parse -> validação -> lotes -> conversão PTAX -> COPY.
 *
 * A memória fica limitada a um lote (`COPY_BATCH_SIZE`), qualquer que seja o tamanho
 * do arquivo: o `for await` só pede a próxima linha depois que o lote anterior foi
 * gravado, então o backpressure se propaga até a leitura do disco.
 */
@Injectable()
export class ImportProcessor {
  private readonly logger = new Logger(ImportProcessor.name);
  private readonly batchSize: number;

  constructor(
    private readonly statusRepository: ImportStatusRepository,
    private readonly batchWriter: TransactionBatchWriter,
    private readonly fileReader: ImportFileReader,
    private readonly converter: BrlConverter,
    @Inject(WORKER_CONFIG) config: Pick<WorkerConfig, 'COPY_BATCH_SIZE'>,
  ) {
    this.batchSize = config.COPY_BATCH_SIZE;
  }

  async process(event: ImportRequestedEvent): Promise<ImportOutcome> {
    const { importId } = event;

    const started = await this.statusRepository.markProcessing(importId);
    if (!started) {
      this.logger.warn(`Importação ${importId} não está pendente; evento ignorado.`);
      return { status: 'skipped' };
    }

    const counters: ImportCounters = { totalRows: 0, validRows: 0, invalidRows: 0 };
    try {
      await pipeline(
        this.fileReader.open(event.storageKey),
        createCsvParser(),
        async (rows: AsyncIterable<RawTransactionRow>) => {
          await this.importRows(importId, rows, counters);
        },
      );
      await this.statusRepository.markCompleted(importId, counters);
      return { status: 'completed', ...counters };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.logger.error(`Importação ${importId} falhou: ${errorMessage}`);
      await this.statusRepository.markFailed(importId, errorMessage, counters);
      return { status: 'failed', errorMessage, ...counters };
    }
  }

  private async importRows(
    importId: string,
    rows: AsyncIterable<RawTransactionRow>,
    counters: ImportCounters,
  ): Promise<void> {
    let batch: ImportedTransaction[] = [];

    for await (const row of rows) {
      counters.totalRows++;
      const result = validateTransactionRow(row);
      if (!result.valid) {
        counters.invalidRows++;
        continue;
      }

      batch.push({ rowNumber: counters.totalRows, ...result.transaction });

      if (batch.length >= this.batchSize) {
        await this.flush(importId, batch, counters);
        batch = [];
      }
    }

    await this.flush(importId, batch, counters);
  }

  private async flush(
    importId: string,
    batch: readonly ImportedTransaction[],
    counters: ImportCounters,
  ): Promise<void> {
    if (batch.length === 0) {
      return;
    }
    // A conversão é por lote: uma consulta de cotações resolve milhares de linhas.
    const { converted, withoutRate } = await this.converter.convert(batch);
    await this.batchWriter.write(importId, converted);

    counters.validRows += converted.length;
    counters.invalidRows += withoutRate.length;
    await this.statusRepository.updateProgress(importId, counters);
  }
}

function createCsvParser(): ReturnType<typeof parse> {
  return parse({
    bom: true,
    skip_empty_lines: true,
    // Linha com colunas a menos vira linha inválida (campo ausente), não erro fatal do arquivo.
    relax_column_count: true,
    columns: (header: string[]) => {
      const columns = header.map((column) => column.trim().toLowerCase());
      const missing = findMissingColumns(columns);
      if (missing.length > 0) {
        throw new Error(`Cabeçalho inválido: colunas obrigatórias ausentes: ${missing.join(', ')}`);
      }
      return columns;
    },
  });
}

import { pipeline } from 'node:stream/promises';
import {
  findMissingColumns,
  type ImportRequestedEvent,
  type RawTransactionRow,
  validateTransactionRow,
} from '@extrato/domain';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { parse } from 'csv-parse';
import { isTransientError } from '../common/transient-error';
import { WORKER_CONFIG, type WorkerConfig } from '../config/worker.config';
import { BrlConverter } from '../exchange/brl-converter';
import {
  type ImportClaim,
  type ImportCounters,
  type ImportedTransaction,
  type RowError,
} from './imported-transaction';
import { ImportBatchWriter } from './ports/import-batch.writer';
import { ImportFileReader } from './ports/import-file.reader';
import { ImportStatusRepository } from './ports/import-status.repository';
import { ProcessingSupersededError } from './processing-superseded.error';

export type ImportOutcome =
  | ({ status: 'completed' } & ImportCounters)
  /** `retryable`: falha transitória que esgotou as tentativas (candidata à DLQ). */
  | { status: 'failed'; errorMessage: string; retryable: boolean }
  /** Falha transitória com tentativas restantes: o chamador agenda a retentativa. */
  | { status: 'retry'; errorMessage: string }
  /** Importação já terminada (evento reentregue) ou assumida por outra tentativa. */
  | { status: 'skipped'; reason: 'already-finished' | 'superseded' };

export interface ProcessOptions {
  /** Última tentativa: uma falha transitória vira falha definitiva. */
  isLastAttempt: boolean;
}

/**
 * Processa um arquivo de importação de ponta a ponta, em stream:
 * arquivo -> csv-parse -> validação -> lotes -> conversão PTAX -> COPY + checkpoint.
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
    private readonly batchWriter: ImportBatchWriter,
    private readonly fileReader: ImportFileReader,
    private readonly converter: BrlConverter,
    @Inject(WORKER_CONFIG) config: Pick<WorkerConfig, 'COPY_BATCH_SIZE'>,
  ) {
    this.batchSize = config.COPY_BATCH_SIZE;
  }

  async process(event: ImportRequestedEvent, options: ProcessOptions): Promise<ImportOutcome> {
    const claim = await this.statusRepository.claim(event.importId);
    if (!claim) {
      this.logger.warn(`Importação ${event.importId} já terminou; evento ignorado.`);
      return { status: 'skipped', reason: 'already-finished' };
    }
    if (claim.checkpoint.totalRows > 0) {
      this.logger.log(
        `Importação ${claim.importId}: tentativa ${claim.attempt} retoma após a linha ${claim.checkpoint.totalRows}`,
      );
    }

    const counters: ImportCounters = { ...claim.checkpoint };
    try {
      await pipeline(
        this.fileReader.open(event.storageKey),
        createCsvParser(),
        async (rows: AsyncIterable<RawTransactionRow>) => {
          await this.importRows(claim, rows, counters);
        },
      );
      await this.statusRepository.markCompleted(claim, counters);
      return { status: 'completed', ...counters };
    } catch (error) {
      return this.handleFailure(claim, error, options);
    }
  }

  private async handleFailure(
    claim: ImportClaim,
    error: unknown,
    options: ProcessOptions,
  ): Promise<ImportOutcome> {
    if (error instanceof ProcessingSupersededError) {
      this.logger.warn(error.message);
      return { status: 'skipped', reason: 'superseded' };
    }

    const errorMessage = error instanceof Error ? error.message : String(error);
    const retryable = isTransientError(error);

    if (retryable && !options.isLastAttempt) {
      this.logger.warn(
        `Importação ${claim.importId} (tentativa ${claim.attempt}): ${errorMessage}`,
      );
      await this.statusRepository.markRetrying(claim, errorMessage);
      return { status: 'retry', errorMessage };
    }

    this.logger.error(`Importação ${claim.importId} falhou: ${errorMessage}`);
    await this.statusRepository.markFailed(claim, errorMessage);
    return { status: 'failed', errorMessage, retryable };
  }

  private async importRows(
    claim: ImportClaim,
    rows: AsyncIterable<RawTransactionRow>,
    counters: ImportCounters,
  ): Promise<void> {
    const alreadyImported = claim.checkpoint.totalRows;
    let rowNumber = 0;
    let pending: ImportedTransaction[] = [];
    let errors: RowError[] = [];

    for await (const row of rows) {
      rowNumber++;
      // Retomada: linhas até o checkpoint já foram gravadas por uma tentativa anterior.
      if (rowNumber <= alreadyImported) {
        continue;
      }
      counters.totalRows = rowNumber;

      const result = validateTransactionRow(row);
      if (result.valid) {
        pending.push({ rowNumber, ...result.transaction });
      } else {
        counters.invalidRows++;
        for (const fieldError of result.errors) {
          errors.push({ rowNumber, ...fieldError });
        }
      }

      // Erros também contam para o tamanho do lote: um arquivo todo inválido não
      // pode acumular milhões de erros em memória.
      if (pending.length + errors.length >= this.batchSize) {
        await this.flush(claim, pending, errors, counters);
        pending = [];
        errors = [];
      }
    }

    await this.flush(claim, pending, errors, counters);
  }

  private async flush(
    claim: ImportClaim,
    pending: readonly ImportedTransaction[],
    errors: RowError[],
    counters: ImportCounters,
  ): Promise<void> {
    if (pending.length === 0 && errors.length === 0) {
      return;
    }
    // A conversão é por lote: uma consulta de cotações resolve milhares de linhas.
    const { converted, withoutRate } = await this.converter.convert(pending);
    for (const transaction of withoutRate) {
      counters.invalidRows++;
      errors.push({
        rowNumber: transaction.rowNumber,
        field: 'currency',
        value: transaction.currency,
        reason: `cotação PTAX indisponível para ${transaction.occurredOn}`,
      });
    }
    counters.validRows += converted.length;

    await this.batchWriter.write(claim, {
      transactions: converted,
      errors,
      counters: { ...counters },
    });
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

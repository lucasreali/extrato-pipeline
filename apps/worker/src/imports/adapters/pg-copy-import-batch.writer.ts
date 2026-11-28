import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PG_POOL } from '@extrato/database';
import { Inject, Injectable } from '@nestjs/common';
import { Pool, type PoolClient } from 'pg';
import { from as copyFrom } from 'pg-copy-streams';
import { type ImportBatch, type ImportClaim } from '../imported-transaction';
import { ImportBatchWriter } from '../ports/import-batch.writer';
import { ProcessingSupersededError } from '../processing-superseded.error';
import {
  COPY_IMPORT_ERRORS_SQL,
  COPY_TRANSACTIONS_SQL,
  toErrorCopyLine,
  toTransactionCopyLine,
} from './copy-csv';

/** Linhas agrupadas por chunk enviado ao socket: evita milhares de writes minúsculos. */
const LINES_PER_CHUNK = 1_000;

const CHECKPOINT_SQL = `
  UPDATE imports SET total_rows = $3, valid_rows = $4, invalid_rows = $5
  WHERE id = $1 AND processing_token = $2`;

/**
 * Grava cada lote numa transação: COPY das transações, COPY dos erros e o checkpoint.
 * Se o worker cair no meio, a transação é desfeita e o checkpoint continua no último
 * lote confirmado: a retentativa retoma dali sem duplicar nem perder linhas.
 */
@Injectable()
export class PgCopyImportBatchWriter extends ImportBatchWriter {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {
    super();
  }

  async write(claim: ImportClaim, batch: ImportBatch): Promise<void> {
    // pg-copy-streams exige um client dedicado; nunca usar pool.query() com COPY.
    const client = await this.pool.connect();
    let failure: Error | undefined;
    try {
      await client.query('BEGIN');
      await copyLines(client, COPY_TRANSACTIONS_SQL, batch.transactions, (transaction) =>
        toTransactionCopyLine(claim.importId, transaction),
      );
      await copyLines(client, COPY_IMPORT_ERRORS_SQL, batch.errors, (error) =>
        toErrorCopyLine(claim.importId, error),
      );

      const { totalRows, validRows, invalidRows } = batch.counters;
      const checkpoint = await client.query(CHECKPOINT_SQL, [
        claim.importId,
        claim.token,
        totalRows,
        validRows,
        invalidRows,
      ]);
      if (checkpoint.rowCount === 0) {
        throw new ProcessingSupersededError(claim.importId);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      failure = error instanceof Error ? error : new Error(String(error));
      throw failure;
    } finally {
      // Em erro de conexão, descarta o client em vez de devolvê-lo ao pool em estado incerto.
      client.release(
        failure && !(failure instanceof ProcessingSupersededError) ? failure : undefined,
      );
    }
  }
}

async function copyLines<T>(
  client: PoolClient,
  sql: string,
  items: readonly T[],
  toLine: (item: T) => string,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  await pipeline(Readable.from(toChunks(items, toLine)), client.query(copyFrom(sql)));
}

function* toChunks<T>(items: readonly T[], toLine: (item: T) => string): Generator<string> {
  for (let start = 0; start < items.length; start += LINES_PER_CHUNK) {
    yield `${items
      .slice(start, start + LINES_PER_CHUNK)
      .map(toLine)
      .join('\n')}\n`;
  }
}

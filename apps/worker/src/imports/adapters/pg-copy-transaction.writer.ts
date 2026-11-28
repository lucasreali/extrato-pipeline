import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PG_POOL } from '@extrato/database';
import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { from as copyFrom } from 'pg-copy-streams';
import { type ConvertedTransaction } from '../imported-transaction';
import { TransactionBatchWriter } from '../ports/transaction-batch.writer';
import { COPY_TRANSACTIONS_SQL, toCopyCsvLine } from './copy-csv';

/** Linhas agrupadas por chunk enviado ao socket: evita milhares de writes minúsculos. */
const LINES_PER_CHUNK = 1_000;

/**
 * Grava lotes com COPY FROM STDIN: o Postgres recebe um fluxo contínuo de linhas,
 * sem parse e planejamento de um INSERT por linha. Cada lote é uma transação própria.
 */
@Injectable()
export class PgCopyTransactionWriter extends TransactionBatchWriter {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {
    super();
  }

  async write(importId: string, transactions: readonly ConvertedTransaction[]): Promise<void> {
    if (transactions.length === 0) {
      return;
    }

    // pg-copy-streams exige um client dedicado; nunca usar pool.query() com COPY.
    const client = await this.pool.connect();
    let failure: Error | undefined;
    try {
      const copyStream = client.query(copyFrom(COPY_TRANSACTIONS_SQL));
      await pipeline(Readable.from(toChunks(importId, transactions)), copyStream);
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
      throw failure;
    } finally {
      // Em caso de erro, descarta a conexão em vez de devolvê-la ao pool em estado incerto.
      client.release(failure);
    }
  }
}

function* toChunks(
  importId: string,
  transactions: readonly ConvertedTransaction[],
): Generator<string> {
  for (let start = 0; start < transactions.length; start += LINES_PER_CHUNK) {
    const lines = transactions
      .slice(start, start + LINES_PER_CHUNK)
      .map((transaction) => toCopyCsvLine(importId, transaction));
    yield `${lines.join('\n')}\n`;
  }
}

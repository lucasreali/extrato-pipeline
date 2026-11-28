import { Readable } from 'node:stream';
import { type ImportCounters, type ImportedTransaction } from '../imported-transaction';
import { ImportFileReader } from '../ports/import-file.reader';
import { ImportStatusRepository } from '../ports/import-status.repository';
import { TransactionBatchWriter } from '../ports/transaction-batch.writer';

type StatusEvent =
  | { type: 'processing' }
  | { type: 'progress'; counters: ImportCounters }
  | { type: 'completed'; counters: ImportCounters }
  | { type: 'failed'; errorMessage: string; counters: ImportCounters };

export class InMemoryImportStatusRepository extends ImportStatusRepository {
  readonly events: StatusEvent[] = [];

  constructor(private pending = true) {
    super();
  }

  async markProcessing(): Promise<boolean> {
    if (!this.pending) {
      return false;
    }
    this.pending = false;
    this.events.push({ type: 'processing' });
    return true;
  }

  async updateProgress(_importId: string, counters: ImportCounters): Promise<void> {
    this.events.push({ type: 'progress', counters: { ...counters } });
  }

  async markCompleted(_importId: string, counters: ImportCounters): Promise<void> {
    this.events.push({ type: 'completed', counters: { ...counters } });
  }

  async markFailed(
    _importId: string,
    errorMessage: string,
    counters: ImportCounters,
  ): Promise<void> {
    this.events.push({ type: 'failed', errorMessage, counters: { ...counters } });
  }
}

export class RecordingBatchWriter extends TransactionBatchWriter {
  readonly batches: ImportedTransaction[][] = [];

  constructor(private readonly failOnBatch?: number) {
    super();
  }

  async write(_importId: string, transactions: readonly ImportedTransaction[]): Promise<void> {
    if (this.failOnBatch === this.batches.length + 1) {
      throw new Error('conexão perdida');
    }
    this.batches.push([...transactions]);
  }
}

export class StringFileReader extends ImportFileReader {
  constructor(private readonly content: string) {
    super();
  }

  open(): Readable {
    // Chunks pequenos para exercitar linhas quebradas entre chunks, como num arquivo real.
    const chunks = this.content.match(/[\s\S]{1,7}/g) ?? [];
    return Readable.from(chunks);
  }
}

export class MissingFileReader extends ImportFileReader {
  open(): Readable {
    return new Readable({
      read() {
        this.destroy(new Error('ENOENT: arquivo não encontrado'));
      },
    });
  }
}

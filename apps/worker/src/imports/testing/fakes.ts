import { Readable } from 'node:stream';
import { type ApplicableRate } from '@extrato/domain';
import { ExchangeRateProvider, rateKeyOf } from '../../exchange/ports/exchange-rate.provider';
import { type RateKey } from '../../exchange/ports/ptax-rate.repository';
import {
  type ConvertedTransaction,
  type ImportBatch,
  type ImportClaim,
  type ImportCounters,
  type RowError,
} from '../imported-transaction';
import { ImportBatchWriter } from '../ports/import-batch.writer';
import { ImportFileReader } from '../ports/import-file.reader';
import { ImportStatusRepository } from '../ports/import-status.repository';
import { ProcessingSupersededError } from '../processing-superseded.error';

type Status = 'pending' | 'processing' | 'retrying' | 'completed' | 'failed';

const ZERO: ImportCounters = { totalRows: 0, validRows: 0, invalidRows: 0 };

/**
 * Estado de uma importação em memória, compartilhado pelo repositório e pelo writer
 * como no banco real: o checkpoint gravado pelo writer é o que o próximo claim lê.
 */
export class InMemoryImportState {
  status: Status = 'pending';
  token: string | null = null;
  attempts = 0;
  checkpoint: ImportCounters = { ...ZERO };
  errorMessage: string | null = null;
  readonly transactions: ConvertedTransaction[] = [];
  readonly errors: RowError[] = [];
  readonly batches: ImportBatch[] = [];
}

export class InMemoryImportStatusRepository extends ImportStatusRepository {
  constructor(private readonly state: InMemoryImportState) {
    super();
  }

  async claim(importId: string): Promise<ImportClaim | null> {
    if (this.state.status === 'completed' || this.state.status === 'failed') {
      return null;
    }
    this.state.attempts++;
    this.state.status = 'processing';
    this.state.token = `token-${this.state.attempts}`;
    return {
      importId,
      token: this.state.token,
      attempt: this.state.attempts,
      checkpoint: { ...this.state.checkpoint },
    };
  }

  async markCompleted(claim: ImportClaim, counters: ImportCounters): Promise<void> {
    if (this.owns(claim)) {
      Object.assign(this.state, { status: 'completed', checkpoint: { ...counters }, token: null });
    }
  }

  async markRetrying(claim: ImportClaim, errorMessage: string): Promise<void> {
    if (this.owns(claim)) {
      Object.assign(this.state, { status: 'retrying', errorMessage });
    }
  }

  async markFailed(claim: ImportClaim, errorMessage: string): Promise<void> {
    if (this.owns(claim)) {
      Object.assign(this.state, { status: 'failed', errorMessage, token: null });
    }
  }

  private owns(claim: ImportClaim): boolean {
    return this.state.token === claim.token;
  }
}

export class InMemoryBatchWriter extends ImportBatchWriter {
  /** Falha (sem gravar nada, como um rollback) quando o número do lote estiver aqui. */
  readonly failOnBatches = new Set<number>();
  failure: () => Error = () => new Error('conexão perdida');
  private attemptedBatches = 0;

  constructor(private readonly state: InMemoryImportState) {
    super();
  }

  async write(claim: ImportClaim, batch: ImportBatch): Promise<void> {
    this.attemptedBatches++;
    if (this.failOnBatches.has(this.attemptedBatches)) {
      throw this.failure();
    }
    if (this.state.token !== claim.token) {
      throw new ProcessingSupersededError(claim.importId);
    }
    this.state.batches.push(batch);
    this.state.transactions.push(...batch.transactions);
    this.state.errors.push(...batch.errors);
    this.state.checkpoint = { ...batch.counters };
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
        this.destroy(
          Object.assign(new Error('ENOENT: arquivo não encontrado'), { code: 'ENOENT' }),
        );
      },
    });
  }
}

/** Cotação fixa por moeda, em qualquer data até `lastClosedDay`. */
export class FixedRateProvider extends ExchangeRateProvider {
  constructor(
    private readonly sellRates: Record<string, string> = { USD: '5.00000000' },
    private readonly lastClosedDay = '2099-12-31',
  ) {
    super();
  }

  async getApplicableRates(keys: readonly RateKey[]): Promise<Map<string, ApplicableRate>> {
    const result = new Map<string, ApplicableRate>();
    for (const key of keys) {
      const sellRate = this.sellRates[key.currency];
      if (sellRate && key.referenceDate <= this.lastClosedDay) {
        result.set(rateKeyOf(key), {
          ...key,
          quotedOn: key.referenceDate,
          buyRate: sellRate,
          sellRate,
        });
      }
    }
    return result;
  }
}

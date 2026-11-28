import { type ImportRequestedEvent } from '@extrato/domain';
import { describe, expect, it } from 'vitest';
import { BrlConverter } from '../exchange/brl-converter';
import { PtaxUnavailableError } from '../exchange/ports/ptax-quote.source';
import { ImportProcessor } from './import-processor';
import { type ImportFileReader } from './ports/import-file.reader';
import {
  FixedRateProvider,
  InMemoryBatchWriter,
  InMemoryImportState,
  InMemoryImportStatusRepository,
  MissingFileReader,
  StringFileReader,
} from './testing/fakes';

const event: ImportRequestedEvent = {
  importId: '3f2b8c1e-7d4a-4f6b-9c2d-1a2b3c4d5e6f',
  storageKey: '3f2b8c1e-7d4a-4f6b-9c2d-1a2b3c4d5e6f.csv',
  requestedAt: '2024-03-15T10:00:00.000Z',
};

const FIRST_ATTEMPT = { isLastAttempt: false };
const LAST_ATTEMPT = { isLastAttempt: true };
const HEADER = 'external_id,date,description,amount,currency,category';

function csv(...rows: string[]): string {
  return `${[HEADER, ...rows].join('\n')}\n`;
}

function brlRows(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `TX-${i + 1},2024-03-01,Item ${i + 1},1.00,BRL,`);
}

function setup(options: {
  reader: ImportFileReader;
  batchSize?: number;
  rates?: FixedRateProvider;
}) {
  const state = new InMemoryImportState();
  const writer = new InMemoryBatchWriter(state);
  const processor = new ImportProcessor(
    new InMemoryImportStatusRepository(state),
    writer,
    options.reader,
    new BrlConverter(options.rates ?? new FixedRateProvider()),
    { COPY_BATCH_SIZE: options.batchSize ?? 100 },
  );
  return { processor, state, writer };
}

describe('ImportProcessor', () => {
  it('grava as linhas válidas e registra um erro por campo inválido', async () => {
    const { processor, state } = setup({
      reader: new StringFileReader(
        csv(
          'TX-1,2024-03-01,Mercado,-150.75,BRL,alimentação',
          'TX-2,2024-02-30,Data inválida,abc,BRL,',
          'TX-3,2024-03-02,"Loja, com vírgula",99.90,USD,',
        ),
      ),
    });

    const outcome = await processor.process(event, FIRST_ATTEMPT);

    expect(outcome).toEqual({ status: 'completed', totalRows: 3, validRows: 2, invalidRows: 1 });
    expect(state.transactions).toEqual([
      expect.objectContaining({ rowNumber: 1, externalId: 'TX-1', amountCents: -15075 }),
      expect.objectContaining({ rowNumber: 3, amountBrlCents: 49_950, ptaxRate: '5.00000000' }),
    ]);
    expect(state.errors).toEqual([
      { rowNumber: 2, field: 'date', value: '2024-02-30', reason: 'data inválida, use YYYY-MM-DD' },
      expect.objectContaining({ rowNumber: 2, field: 'amount', value: 'abc' }),
    ]);
    expect(state.status).toBe('completed');
  });

  it('divide em lotes e grava o checkpoint junto com cada lote', async () => {
    const { processor, state } = setup({
      reader: new StringFileReader(csv(...brlRows(5))),
      batchSize: 2,
    });

    await processor.process(event, FIRST_ATTEMPT);

    expect(
      state.batches.map((batch) => [batch.transactions.length, batch.counters.totalRows]),
    ).toEqual([
      [2, 2],
      [2, 4],
      [1, 5],
    ]);
  });

  it('conta erros no tamanho do lote: arquivo todo inválido não acumula em memória', async () => {
    const invalid = Array.from({ length: 5 }, (_, i) => `TX-${i},data-ruim,X,1.00,BRL,`);
    const { processor, state } = setup({
      reader: new StringFileReader(csv(...invalid)),
      batchSize: 2,
    });

    await processor.process(event, FIRST_ATTEMPT);

    expect(state.batches.map((batch) => batch.errors.length)).toEqual([2, 2, 1]);
  });

  it('aceita cabeçalho em qualquer ordem e com BOM', async () => {
    const { processor } = setup({
      reader: new StringFileReader(
        '﻿currency,amount,date,external_id,description\nBRL,5.00,2024-03-01,TX-1,Café\n',
      ),
    });

    await expect(processor.process(event, FIRST_ATTEMPT)).resolves.toMatchObject({
      status: 'completed',
      validRows: 1,
    });
  });

  it('trata linha com colunas a menos como inválida, sem derrubar o arquivo', async () => {
    const { processor } = setup({
      reader: new StringFileReader(csv('TX-1,2024-03-01', 'TX-2,2024-03-01,Ok,1.00,BRL,')),
    });

    await expect(processor.process(event, FIRST_ATTEMPT)).resolves.toMatchObject({
      status: 'completed',
      validRows: 1,
      invalidRows: 1,
    });
  });

  it('converte moeda estrangeira pela PTAX e registra erro quando não há cotação', async () => {
    const { processor, state } = setup({
      reader: new StringFileReader(
        csv('TX-1,2024-03-01,Hotel,-100.00,EUR,', 'TX-2,2024-03-20,Hoje,-1.00,EUR,'),
      ),
      rates: new FixedRateProvider({ EUR: '5.45370000' }, '2024-03-19'),
    });

    const outcome = await processor.process(event, FIRST_ATTEMPT);

    expect(outcome).toMatchObject({ validRows: 1, invalidRows: 1 });
    expect(state.transactions[0]).toMatchObject({
      amountBrlCents: -54_537,
      ptaxQuotedOn: '2024-03-01',
    });
    expect(state.errors).toEqual([
      {
        rowNumber: 2,
        field: 'currency',
        value: 'EUR',
        reason: 'cotação PTAX indisponível para 2024-03-20',
      },
    ]);
  });

  describe('falhas', () => {
    it('erro permanente (cabeçalho inválido) falha sem retentativa', async () => {
      const { processor, state } = setup({
        reader: new StringFileReader('external_id,date\nTX-1,2024-03-01\n'),
      });

      const outcome = await processor.process(event, FIRST_ATTEMPT);

      expect(outcome).toMatchObject({ status: 'failed', retryable: false });
      expect(state.status).toBe('failed');
      expect(state.errorMessage).toContain('description, amount, currency');
    });

    it('arquivo inexistente é falha permanente', async () => {
      const { processor } = setup({ reader: new MissingFileReader() });

      await expect(processor.process(event, FIRST_ATTEMPT)).resolves.toMatchObject({
        status: 'failed',
        retryable: false,
      });
    });

    it('erro transitório com tentativas restantes pede retentativa e deixa status retrying', async () => {
      const { processor, state, writer } = setup({
        reader: new StringFileReader(csv(...brlRows(2))),
      });
      writer.failOnBatches.add(1);
      writer.failure = () => new PtaxUnavailableError('API fora do ar');

      const outcome = await processor.process(event, FIRST_ATTEMPT);

      expect(outcome).toEqual({ status: 'retry', errorMessage: 'API fora do ar' });
      expect(state.status).toBe('retrying');
    });

    it('erro transitório na última tentativa falha e marca como retryable (vai para a DLQ)', async () => {
      const { processor, state, writer } = setup({
        reader: new StringFileReader(csv(...brlRows(2))),
      });
      writer.failOnBatches.add(1);
      writer.failure = () => new PtaxUnavailableError('API fora do ar');

      await expect(processor.process(event, LAST_ATTEMPT)).resolves.toMatchObject({
        status: 'failed',
        retryable: true,
      });
      expect(state.status).toBe('failed');
    });
  });

  describe('retomada após falha', () => {
    it('continua do checkpoint sem duplicar nem perder linhas', async () => {
      const { processor, state, writer } = setup({
        reader: new StringFileReader(csv(...brlRows(7))),
        batchSize: 2,
      });
      writer.failOnBatches.add(3); // lotes 1 e 2 gravados; o 3º cai (rollback)
      writer.failure = () => Object.assign(new Error('conexão caiu'), { code: 'ECONNRESET' });

      await expect(processor.process(event, FIRST_ATTEMPT)).resolves.toMatchObject({
        status: 'retry',
      });
      expect(state.checkpoint.totalRows).toBe(4);

      const outcome = await processor.process(event, FIRST_ATTEMPT);

      expect(outcome).toEqual({ status: 'completed', totalRows: 7, validRows: 7, invalidRows: 0 });
      expect(state.transactions.map((t) => t.rowNumber)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(state.attempts).toBe(2);
    });

    it('ignora evento de importação já terminada (reentrega)', async () => {
      const { processor, state } = setup({ reader: new StringFileReader(csv(...brlRows(1))) });
      await processor.process(event, FIRST_ATTEMPT);

      await expect(processor.process(event, FIRST_ATTEMPT)).resolves.toEqual({
        status: 'skipped',
        reason: 'already-finished',
      });
      expect(state.transactions).toHaveLength(1);
    });

    it('para sem mexer no estado quando outra tentativa assumiu (fencing)', async () => {
      const state = new InMemoryImportState();
      const repository = new InMemoryImportStatusRepository(state);
      const writer = new InMemoryBatchWriter(state);
      const processor = new ImportProcessor(
        repository,
        writer,
        new StringFileReader(csv(...brlRows(4))),
        new BrlConverter(new FixedRateProvider()),
        { COPY_BATCH_SIZE: 2 },
      );
      // Simula uma entrega duplicada que assume a importação no meio do processamento.
      const originalWrite = writer.write.bind(writer);
      let stolen = false;
      writer.write = async (claim, batch) => {
        if (!stolen) {
          stolen = true;
          await repository.claim(event.importId);
        }
        return originalWrite(claim, batch);
      };

      const outcome = await processor.process(event, FIRST_ATTEMPT);

      expect(outcome).toEqual({ status: 'skipped', reason: 'superseded' });
      expect(state.transactions).toHaveLength(0);
      expect(state.status).toBe('processing');
    });
  });
});

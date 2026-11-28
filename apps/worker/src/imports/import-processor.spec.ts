import { type ImportRequestedEvent } from '@extrato/domain';
import { describe, expect, it } from 'vitest';
import { BrlConverter } from '../exchange/brl-converter';
import { ImportProcessor } from './import-processor';
import { type ImportFileReader } from './ports/import-file.reader';
import {
  FixedRateProvider,
  InMemoryImportStatusRepository,
  MissingFileReader,
  RecordingBatchWriter,
  StringFileReader,
} from './testing/fakes';

const event: ImportRequestedEvent = {
  importId: '3f2b8c1e-7d4a-4f6b-9c2d-1a2b3c4d5e6f',
  storageKey: '3f2b8c1e-7d4a-4f6b-9c2d-1a2b3c4d5e6f.csv',
  requestedAt: '2024-03-15T10:00:00.000Z',
};

const HEADER = 'external_id,date,description,amount,currency,category';

function csv(...rows: string[]): string {
  return `${[HEADER, ...rows].join('\n')}\n`;
}

function setup(options: {
  reader: ImportFileReader;
  batchSize?: number;
  failOnBatch?: number;
  rates?: FixedRateProvider;
}) {
  const statusRepository = new InMemoryImportStatusRepository();
  const batchWriter = new RecordingBatchWriter(options.failOnBatch);
  const processor = new ImportProcessor(
    statusRepository,
    batchWriter,
    options.reader,
    new BrlConverter(options.rates ?? new FixedRateProvider()),
    { COPY_BATCH_SIZE: options.batchSize ?? 100 },
  );
  return { processor, statusRepository, batchWriter };
}

describe('ImportProcessor', () => {
  it('grava as linhas válidas e conta as inválidas', async () => {
    const { processor, batchWriter, statusRepository } = setup({
      reader: new StringFileReader(
        csv(
          'TX-1,2024-03-01,Mercado,-150.75,BRL,alimentação',
          'TX-2,2024-02-30,Data inválida,10.00,BRL,',
          'TX-3,2024-03-02,"Loja, com vírgula",99.90,USD,',
        ),
      ),
    });

    const outcome = await processor.process(event);

    expect(outcome).toEqual({ status: 'completed', totalRows: 3, validRows: 2, invalidRows: 1 });
    expect(batchWriter.batches.flat()).toEqual([
      expect.objectContaining({ rowNumber: 1, externalId: 'TX-1', amountCents: -15075 }),
      expect.objectContaining({
        rowNumber: 3,
        description: 'Loja, com vírgula',
        category: null,
        amountBrlCents: 49_950,
        ptaxRate: '5.00000000',
      }),
    ]);
    expect(statusRepository.events.at(-1)).toEqual({
      type: 'completed',
      counters: { totalRows: 3, validRows: 2, invalidRows: 1 },
    });
  });

  it('divide em lotes do tamanho configurado e atualiza o progresso a cada lote', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => `TX-${i},2024-03-01,Item ${i},1.00,BRL,`);
    const { processor, batchWriter, statusRepository } = setup({
      reader: new StringFileReader(csv(...rows)),
      batchSize: 2,
    });

    await processor.process(event);

    expect(batchWriter.batches.map((batch) => batch.length)).toEqual([2, 2, 1]);
    expect(statusRepository.events.filter((e) => e.type === 'progress')).toHaveLength(3);
  });

  it('aceita cabeçalho em qualquer ordem e com BOM', async () => {
    const { processor } = setup({
      reader: new StringFileReader(
        '﻿currency,amount,date,external_id,description\nBRL,5.00,2024-03-01,TX-1,Café\n',
      ),
    });

    await expect(processor.process(event)).resolves.toMatchObject({
      status: 'completed',
      validRows: 1,
    });
  });

  it('trata linha com colunas a menos como inválida, sem derrubar o arquivo', async () => {
    const { processor } = setup({
      reader: new StringFileReader(csv('TX-1,2024-03-01', 'TX-2,2024-03-01,Ok,1.00,BRL,')),
    });

    await expect(processor.process(event)).resolves.toMatchObject({
      status: 'completed',
      validRows: 1,
      invalidRows: 1,
    });
  });

  it('falha a importação quando faltam colunas obrigatórias no cabeçalho', async () => {
    const { processor, batchWriter, statusRepository } = setup({
      reader: new StringFileReader('external_id,date\nTX-1,2024-03-01\n'),
    });

    const outcome = await processor.process(event);

    expect(outcome).toMatchObject({ status: 'failed' });
    expect(outcome.status === 'failed' && outcome.errorMessage).toContain(
      'description, amount, currency',
    );
    expect(batchWriter.batches).toHaveLength(0);
    expect(statusRepository.events.at(-1)?.type).toBe('failed');
  });

  it('marca como falha quando a gravação de um lote quebra no meio', async () => {
    const rows = Array.from({ length: 4 }, (_, i) => `TX-${i},2024-03-01,Item,1.00,BRL,`);
    const { processor, statusRepository } = setup({
      reader: new StringFileReader(csv(...rows)),
      batchSize: 2,
      failOnBatch: 2,
    });

    const outcome = await processor.process(event);

    expect(outcome).toMatchObject({ status: 'failed', errorMessage: 'conexão perdida' });
    expect(statusRepository.events.at(-1)?.type).toBe('failed');
  });

  it('grava BRL sem conversão e converte moeda estrangeira pela PTAX', async () => {
    const { processor, batchWriter } = setup({
      reader: new StringFileReader(
        csv('TX-1,2024-03-01,Mercado,-10.00,BRL,', 'TX-2,2024-03-01,Hotel,-100.00,EUR,'),
      ),
      rates: new FixedRateProvider({ EUR: '5.45370000' }),
    });

    await processor.process(event);

    expect(batchWriter.batches.flat()).toEqual([
      expect.objectContaining({ amountBrlCents: -1_000, ptaxRate: null, ptaxQuotedOn: null }),
      expect.objectContaining({
        amountBrlCents: -54_537,
        ptaxRate: '5.45370000',
        ptaxQuotedOn: '2024-03-01',
      }),
    ]);
  });

  it('conta como inválida a transação estrangeira sem PTAX (ex.: data de hoje)', async () => {
    const { processor, batchWriter } = setup({
      reader: new StringFileReader(
        csv('TX-1,2024-03-01,Ok,1.00,USD,', 'TX-2,2024-03-20,Sem cotação ainda,1.00,USD,'),
      ),
      rates: new FixedRateProvider({ USD: '5.00000000' }, '2024-03-19'),
    });

    await expect(processor.process(event)).resolves.toEqual({
      status: 'completed',
      totalRows: 2,
      validRows: 1,
      invalidRows: 1,
    });
    expect(batchWriter.batches.flat()).toHaveLength(1);
  });

  it('marca como falha quando o arquivo não pode ser lido', async () => {
    const { processor } = setup({ reader: new MissingFileReader() });

    await expect(processor.process(event)).resolves.toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('ENOENT'),
    });
  });

  it('ignora o evento quando a importação não está mais pendente (reentrega)', async () => {
    const statusRepository = new InMemoryImportStatusRepository(false);
    const batchWriter = new RecordingBatchWriter();
    const processor = new ImportProcessor(
      statusRepository,
      batchWriter,
      new StringFileReader(csv('TX-1,2024-03-01,Ok,1.00,BRL,')),
      new BrlConverter(new FixedRateProvider()),
      { COPY_BATCH_SIZE: 10 },
    );

    await expect(processor.process(event)).resolves.toEqual({ status: 'skipped' });
    expect(batchWriter.batches).toHaveLength(0);
  });
});

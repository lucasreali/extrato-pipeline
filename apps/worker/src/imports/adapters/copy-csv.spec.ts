import { describe, expect, it } from 'vitest';
import { type ConvertedTransaction } from '../imported-transaction';
import { toCopyCsvLine } from './copy-csv';

const importId = '3f2b8c1e-7d4a-4f6b-9c2d-1a2b3c4d5e6f';

const transaction: ConvertedTransaction = {
  rowNumber: 7,
  externalId: 'TX-1',
  occurredOn: '2024-03-01',
  description: 'Mercado',
  amountCents: -15075,
  currency: 'BRL',
  category: 'alimentação',
  amountBrlCents: -15075,
  ptaxRate: null,
  ptaxQuotedOn: null,
};

describe('toCopyCsvLine', () => {
  it('serializa as colunas na ordem do COPY', () => {
    expect(toCopyCsvLine(importId, transaction)).toBe(
      `${importId},7,"TX-1",2024-03-01,"Mercado",-15075,BRL,"alimentação",-15075,,`,
    );
  });

  it('escapa aspas e preserva vírgulas e quebras de linha', () => {
    const line = toCopyCsvLine(importId, {
      ...transaction,
      description: 'Loja "A", filial\n2',
    });
    expect(line).toContain('"Loja ""A"", filial\n2"');
  });

  it('emite campo vazio sem aspas para valores nulos (NULL no Postgres)', () => {
    expect(toCopyCsvLine(importId, { ...transaction, category: null })).toContain(',BRL,,');
  });

  it('inclui a PTAX e a data da cotação para moeda estrangeira', () => {
    const line = toCopyCsvLine(importId, {
      ...transaction,
      currency: 'USD',
      amountCents: -3_000,
      amountBrlCents: -14_981,
      ptaxRate: '4.99370000',
      ptaxQuotedOn: '2024-03-01',
    });
    expect(line.endsWith(',USD,"alimentação",-14981,4.99370000,2024-03-01')).toBe(true);
  });
});

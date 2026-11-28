import { describe, expect, it } from 'vitest';
import { type ImportedTransaction } from '../imported-transaction';
import { toCopyCsvLine } from './copy-csv';

const importId = '3f2b8c1e-7d4a-4f6b-9c2d-1a2b3c4d5e6f';

const transaction: ImportedTransaction = {
  rowNumber: 7,
  externalId: 'TX-1',
  occurredOn: '2024-03-01',
  description: 'Mercado',
  amountCents: -15075,
  currency: 'BRL',
  category: 'alimentação',
};

describe('toCopyCsvLine', () => {
  it('serializa as colunas na ordem do COPY', () => {
    expect(toCopyCsvLine(importId, transaction)).toBe(
      `${importId},7,"TX-1",2024-03-01,"Mercado",-15075,BRL,"alimentação"`,
    );
  });

  it('escapa aspas e preserva vírgulas e quebras de linha', () => {
    const line = toCopyCsvLine(importId, {
      ...transaction,
      description: 'Loja "A", filial\n2',
    });
    expect(line).toContain('"Loja ""A"", filial\n2"');
  });

  it('emite campo vazio sem aspas para categoria nula (NULL no Postgres)', () => {
    expect(toCopyCsvLine(importId, { ...transaction, category: null }).endsWith(',BRL,')).toBe(
      true,
    );
  });
});

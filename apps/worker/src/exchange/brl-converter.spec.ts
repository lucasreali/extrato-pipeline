import { describe, expect, it } from 'vitest';
import { type ImportedTransaction } from '../imports/imported-transaction';
import { FixedRateProvider } from '../imports/testing/fakes';
import { BrlConverter } from './brl-converter';

function transaction(overrides: Partial<ImportedTransaction>): ImportedTransaction {
  return {
    rowNumber: 1,
    externalId: 'TX-1',
    occurredOn: '2024-03-01',
    description: 'Compra',
    amountCents: -10_000,
    currency: 'BRL',
    category: null,
    ...overrides,
  };
}

describe('BrlConverter', () => {
  it('mantém BRL sem consultar cotação', async () => {
    const provider = new FixedRateProvider({});
    const result = await new BrlConverter(provider).convert([transaction({})]);

    expect(result.converted).toEqual([
      expect.objectContaining({ amountBrlCents: -10_000, ptaxRate: null, ptaxQuotedOn: null }),
    ]);
  });

  it('converte pela PTAX de venda e separa as transações sem cotação', async () => {
    const result = await new BrlConverter(new FixedRateProvider({ USD: '4.99370000' })).convert([
      transaction({ currency: 'USD', rowNumber: 1 }),
      transaction({ currency: 'GBP', rowNumber: 2 }),
    ]);

    expect(result.converted).toEqual([
      expect.objectContaining({ rowNumber: 1, amountBrlCents: -49_937, ptaxRate: '4.99370000' }),
    ]);
    expect(result.withoutRate.map((t) => t.rowNumber)).toEqual([2]);
  });
});

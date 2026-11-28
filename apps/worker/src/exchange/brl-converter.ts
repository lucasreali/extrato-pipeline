import { BASE_CURRENCY, convertToBrlCents } from '@extrato/domain';
import { Injectable } from '@nestjs/common';
import {
  type ConvertedTransaction,
  type ImportedTransaction,
} from '../imports/imported-transaction';
import { ExchangeRateProvider, rateKeyOf } from './ports/exchange-rate.provider';

export interface ConversionResult {
  converted: ConvertedTransaction[];
  /** Transações em moeda estrangeira sem PTAX para a data (ex.: data de hoje ou futura). */
  withoutRate: ImportedTransaction[];
}

/** Completa cada transação com o valor em reais, usando a PTAX de venda do dia. */
@Injectable()
export class BrlConverter {
  constructor(private readonly rates: ExchangeRateProvider) {}

  async convert(transactions: readonly ImportedTransaction[]): Promise<ConversionResult> {
    const foreignKeys = transactions
      .filter((transaction) => transaction.currency !== BASE_CURRENCY)
      .map((transaction) => ({
        currency: transaction.currency,
        referenceDate: transaction.occurredOn,
      }));
    const rates =
      foreignKeys.length > 0 ? await this.rates.getApplicableRates(foreignKeys) : new Map();

    const result: ConversionResult = { converted: [], withoutRate: [] };
    for (const transaction of transactions) {
      if (transaction.currency === BASE_CURRENCY) {
        result.converted.push({
          ...transaction,
          amountBrlCents: transaction.amountCents,
          ptaxRate: null,
          ptaxQuotedOn: null,
        });
        continue;
      }

      const rate = rates.get(
        rateKeyOf({ currency: transaction.currency, referenceDate: transaction.occurredOn }),
      );
      if (!rate) {
        result.withoutRate.push(transaction);
        continue;
      }
      result.converted.push({
        ...transaction,
        amountBrlCents: convertToBrlCents(transaction.amountCents, rate.sellRate),
        ptaxRate: rate.sellRate,
        ptaxQuotedOn: rate.quotedOn,
      });
    }
    return result;
  }
}

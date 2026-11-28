import { DATABASE, type Database, ptaxRates } from '@extrato/database';
import { type ApplicableRate } from '@extrato/domain';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, or } from 'drizzle-orm';
import { PtaxRateRepository, type RateKey } from '../ports/ptax-rate.repository';

@Injectable()
export class DrizzlePtaxRateRepository extends PtaxRateRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {
    super();
  }

  async findMany(keys: readonly RateKey[]): Promise<ApplicableRate[]> {
    if (keys.length === 0) {
      return [];
    }
    // Agrupa por moeda: uma condição `currency = X AND reference_date IN (...)` por moeda.
    const datesByCurrency = new Map<string, string[]>();
    for (const { currency, referenceDate } of keys) {
      datesByCurrency.set(currency, [...(datesByCurrency.get(currency) ?? []), referenceDate]);
    }
    const conditions = [...datesByCurrency].map(([currency, dates]) =>
      and(eq(ptaxRates.currency, currency), inArray(ptaxRates.referenceDate, dates)),
    );

    return this.db
      .select()
      .from(ptaxRates)
      .where(or(...conditions));
  }

  async saveMany(rates: readonly ApplicableRate[]): Promise<void> {
    if (rates.length === 0) {
      return;
    }
    // Cotação publicada não muda: se outro worker já gravou, mantém a existente.
    await this.db
      .insert(ptaxRates)
      .values([...rates])
      .onConflictDoNothing();
  }
}

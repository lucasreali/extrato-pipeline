import { type ApplicableRate, addDays, minDate, resolveApplicableRates } from '@extrato/domain';
import { Logger } from '@nestjs/common';
import { type Clock } from '../ports/clock';
import { ExchangeRateProvider, rateKeyOf } from '../ports/exchange-rate.provider';
import { type PtaxQuoteSource } from '../ports/ptax-quote.source';
import { type PtaxRateRepository, type RateKey } from '../ports/ptax-rate.repository';

/** Dias olhados para trás: cobre fim de semana + o maior feriado prolongado com folga. */
const LOOKBACK_DAYS = 10;

export interface CachedPtaxRateProviderOptions {
  /** Dias à frente buscados a cada consulta à API: uma requisição resolve a janela toda. */
  windowDays: number;
}

/**
 * Cotações em três camadas: memória (por processo) -> Postgres (compartilhado entre
 * workers e reinícios) -> API do Banco Central.
 *
 * Numa falta, em vez de buscar só aquele dia, busca uma janela e resolve todos os dias
 * dela de uma vez. Um extrato com 2 anos em 10 moedas custa ~60 requisições, não ~7 mil.
 */
export class CachedPtaxRateProvider extends ExchangeRateProvider {
  private readonly logger = new Logger(CachedPtaxRateProvider.name);
  private readonly memory = new Map<string, ApplicableRate>();

  constructor(
    private readonly source: PtaxQuoteSource,
    private readonly repository: PtaxRateRepository,
    private readonly clock: Clock,
    private readonly options: CachedPtaxRateProviderOptions,
  ) {
    super();
  }

  async getApplicableRates(keys: readonly RateKey[]): Promise<Map<string, ApplicableRate>> {
    const missing = this.missingFromMemory(keys);
    if (missing.length > 0) {
      this.remember(await this.repository.findMany(missing));
    }

    const stillMissing = this.missingFromMemory(missing);
    if (stillMissing.length > 0) {
      await this.fetchFromSource(stillMissing);
    }

    const result = new Map<string, ApplicableRate>();
    for (const key of keys) {
      const rate = this.memory.get(rateKeyOf(key));
      if (rate) {
        result.set(rateKeyOf(key), rate);
      }
    }
    return result;
  }

  private missingFromMemory(keys: readonly RateKey[]): RateKey[] {
    const unique = new Map<string, RateKey>();
    for (const key of keys) {
      const id = rateKeyOf(key);
      if (!this.memory.has(id)) {
        unique.set(id, key);
      }
    }
    return [...unique.values()];
  }

  private remember(rates: readonly ApplicableRate[]): void {
    for (const rate of rates) {
      this.memory.set(rateKeyOf(rate), rate);
    }
  }

  private async fetchFromSource(keys: readonly RateKey[]): Promise<void> {
    // A PTAX de hoje só é final depois do fechamento: só consultamos até ontem.
    const lastClosedDay = addDays(this.clock.today(), -1);
    const datesByCurrency = new Map<string, string[]>();
    for (const { currency, referenceDate } of keys) {
      if (referenceDate <= lastClosedDay) {
        datesByCurrency.set(currency, [...(datesByCurrency.get(currency) ?? []), referenceDate]);
      }
    }

    // Moedas em paralelo; janelas de uma mesma moeda em sequência (cada uma pode cobrir a próxima).
    await Promise.all(
      [...datesByCurrency].map(([currency, dates]) =>
        this.fetchWindows(currency, dates.sort(), lastClosedDay),
      ),
    );
  }

  private async fetchWindows(
    currency: string,
    sortedDates: readonly string[],
    lastClosedDay: string,
  ): Promise<void> {
    let coveredUntil = '';
    for (const date of sortedDates) {
      if (date <= coveredUntil) {
        continue;
      }
      const from = addDays(date, -LOOKBACK_DAYS);
      const to = minDate(addDays(date, this.options.windowDays), lastClosedDay);

      const quotes = await this.source.fetchClosingQuotes(currency, from, to);
      const rates = resolveApplicableRates(quotes, from, to);
      await this.repository.saveMany(rates);
      this.remember(rates);
      coveredUntil = to;

      this.logger.log(`PTAX ${currency} ${from}..${to}: ${rates.length} dias resolvidos`);
    }
  }
}

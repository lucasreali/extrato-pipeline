import { type ApplicableRate, type PtaxQuote } from '@extrato/domain';
import { describe, expect, it } from 'vitest';
import { Clock } from '../ports/clock';
import { rateKeyOf } from '../ports/exchange-rate.provider';
import { PtaxQuoteSource, PtaxUnavailableError } from '../ports/ptax-quote.source';
import { PtaxRateRepository, type RateKey } from '../ports/ptax-rate.repository';
import { CachedPtaxRateProvider } from './cached-ptax-rate.provider';

class FixedClock extends Clock {
  constructor(private readonly date: string) {
    super();
  }
  today(): string {
    return this.date;
  }
}

class InMemoryPtaxRateRepository extends PtaxRateRepository {
  readonly rates = new Map<string, ApplicableRate>();
  findCalls = 0;

  async findMany(keys: readonly RateKey[]): Promise<ApplicableRate[]> {
    this.findCalls++;
    return keys.flatMap((key) => this.rates.get(rateKeyOf(key)) ?? []);
  }

  async saveMany(rates: readonly ApplicableRate[]): Promise<void> {
    for (const rate of rates) this.rates.set(rateKeyOf(rate), rate);
  }
}

/** Publica cotação em todo dia útil (seg-sex), com taxa fixa. */
class BusinessDaySource extends PtaxQuoteSource {
  readonly calls: { currency: string; from: string; to: string }[] = [];
  failing = false;

  async fetchClosingQuotes(currency: string, from: string, to: string): Promise<PtaxQuote[]> {
    this.calls.push({ currency, from, to });
    if (this.failing) throw new PtaxUnavailableError('fora do ar');
    const quotes: PtaxQuote[] = [];
    for (let time = Date.parse(from); time <= Date.parse(to); time += 86_400_000) {
      const day = new Date(time);
      if (day.getUTCDay() !== 0 && day.getUTCDay() !== 6) {
        const quotedOn = day.toISOString().slice(0, 10);
        quotes.push({ currency, quotedOn, buyRate: '5.00000000', sellRate: '5.10000000' });
      }
    }
    return quotes;
  }
}

function setup(today = '2024-12-31') {
  const source = new BusinessDaySource();
  const repository = new InMemoryPtaxRateRepository();
  const provider = new CachedPtaxRateProvider(source, repository, new FixedClock(today), {
    windowDays: 30,
  });
  return { source, repository, provider };
}

const usd = (referenceDate: string): RateKey => ({ currency: 'USD', referenceDate });

describe('CachedPtaxRateProvider', () => {
  it('resolve fim de semana com a cotação de sexta', async () => {
    const { provider } = setup();

    const rates = await provider.getApplicableRates([usd('2024-03-09')]); // sábado

    expect(rates.get('USD:2024-03-09')).toMatchObject({ quotedOn: '2024-03-08' });
  });

  it('uma requisição cobre a janela inteira: datas próximas não geram novas chamadas', async () => {
    const { provider, source } = setup();

    await provider.getApplicableRates([usd('2024-03-01'), usd('2024-03-15'), usd('2024-03-30')]);

    expect(source.calls).toEqual([{ currency: 'USD', from: '2024-02-20', to: '2024-03-31' }]);
  });

  it('consulta moedas diferentes separadamente', async () => {
    const { provider, source } = setup();

    await provider.getApplicableRates([
      usd('2024-03-01'),
      { currency: 'EUR', referenceDate: '2024-03-01' },
    ]);

    expect(source.calls.map((call) => call.currency).sort()).toEqual(['EUR', 'USD']);
  });

  it('usa o cache em memória nas chamadas seguintes', async () => {
    const { provider, source, repository } = setup();
    await provider.getApplicableRates([usd('2024-03-01')]);

    await provider.getApplicableRates([usd('2024-03-05')]);

    expect(source.calls).toHaveLength(1);
    expect(repository.findCalls).toBe(1);
  });

  it('usa o cache do Postgres sem chamar a API (ex.: após reiniciar o worker)', async () => {
    const first = setup();
    await first.provider.getApplicableRates([usd('2024-03-01')]);

    const restarted = new CachedPtaxRateProvider(
      new BusinessDaySource(),
      first.repository,
      new FixedClock('2024-12-31'),
      { windowDays: 30 },
    );
    const source = (restarted as unknown as { source: BusinessDaySource }).source;

    const rates = await restarted.getApplicableRates([usd('2024-03-01')]);

    expect(rates.size).toBe(1);
    expect(source.calls).toHaveLength(0);
  });

  it('não devolve cotação para hoje nem para o futuro, e nem consulta a API para elas', async () => {
    const { provider, source } = setup('2024-03-20');

    const rates = await provider.getApplicableRates([usd('2024-03-20'), usd('2024-04-01')]);

    expect(rates.size).toBe(0);
    expect(source.calls).toHaveLength(0);
  });

  it('nunca busca além de ontem', async () => {
    const { provider, source } = setup('2024-03-20');

    await provider.getApplicableRates([usd('2024-03-18')]);

    expect(source.calls[0]?.to).toBe('2024-03-19');
  });

  it('propaga a indisponibilidade da API', async () => {
    const { provider, source } = setup();
    source.failing = true;

    await expect(provider.getApplicableRates([usd('2024-03-01')])).rejects.toBeInstanceOf(
      PtaxUnavailableError,
    );
  });
});

import { type ApplicableRate } from '@extrato/domain';
import { type RateKey } from './ptax-rate.repository';

export function rateKeyOf({ currency, referenceDate }: RateKey): string {
  return `${currency}:${referenceDate}`;
}

export abstract class ExchangeRateProvider {
  /**
   * Retorna as cotações aplicáveis indexadas por `rateKeyOf`. Chaves sem cotação
   * (ex.: data de hoje, PTAX ainda não publicada) ficam de fora do mapa.
   * Rejeita com `PtaxUnavailableError` se a fonte estiver fora do ar.
   */
  abstract getApplicableRates(keys: readonly RateKey[]): Promise<Map<string, ApplicableRate>>;
}

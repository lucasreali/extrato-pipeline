import { type ApplicableRate } from '@extrato/domain';

export interface RateKey {
  currency: string;
  referenceDate: string;
}

/** Cache persistente de cotações aplicáveis por (moeda, dia). */
export abstract class PtaxRateRepository {
  abstract findMany(keys: readonly RateKey[]): Promise<ApplicableRate[]>;
  abstract saveMany(rates: readonly ApplicableRate[]): Promise<void>;
}

import { Module } from '@nestjs/common';
import { WORKER_CONFIG, type WorkerConfig } from '../config/worker.config';
import { BcbPtaxClient } from './adapters/bcb-ptax.client';
import { CachedPtaxRateProvider } from './adapters/cached-ptax-rate.provider';
import { DrizzlePtaxRateRepository } from './adapters/drizzle-ptax-rate.repository';
import { SystemClock } from './adapters/system-clock';
import { BrlConverter } from './brl-converter';
import { Clock } from './ports/clock';
import { ExchangeRateProvider } from './ports/exchange-rate.provider';
import { PtaxQuoteSource } from './ports/ptax-quote.source';
import { PtaxRateRepository } from './ports/ptax-rate.repository';

@Module({
  providers: [
    BrlConverter,
    { provide: Clock, useClass: SystemClock },
    { provide: PtaxRateRepository, useClass: DrizzlePtaxRateRepository },
    {
      provide: PtaxQuoteSource,
      inject: [WORKER_CONFIG],
      useFactory: (config: WorkerConfig) =>
        new BcbPtaxClient({
          baseUrl: config.PTAX_BASE_URL,
          timeoutMs: config.PTAX_TIMEOUT_MS,
          retry: {
            maxAttempts: config.PTAX_MAX_ATTEMPTS,
            baseDelayMs: config.PTAX_RETRY_BASE_DELAY_MS,
            maxDelayMs: 10_000,
          },
        }),
    },
    {
      provide: ExchangeRateProvider,
      inject: [PtaxQuoteSource, PtaxRateRepository, Clock, WORKER_CONFIG],
      useFactory: (
        source: PtaxQuoteSource,
        repository: PtaxRateRepository,
        clock: Clock,
        config: WorkerConfig,
      ) =>
        new CachedPtaxRateProvider(source, repository, clock, {
          windowDays: config.PTAX_WINDOW_DAYS,
        }),
    },
  ],
  exports: [BrlConverter],
})
export class ExchangeModule {}

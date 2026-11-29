import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { EventPublisher } from './ports/event.publisher';
import { OutboxStore } from './ports/outbox.store';

export const OUTBOX_RELAY_OPTIONS = Symbol('OUTBOX_RELAY_OPTIONS');

export interface OutboxRelayOptions {
  pollIntervalMs: number;
  batchSize: number;
}

/**
 * Publica os eventos do outbox. Roda em dois gatilhos:
 * - `notify()`, chamado logo após o commit de um upload: latência mínima no caminho feliz;
 * - polling a cada `pollIntervalMs`: pega o que ficou para trás (broker fora, api reiniciada).
 *
 * Execuções nunca se sobrepõem no mesmo processo: um `notify()` durante uma execução
 * agenda mais uma rodada no fim, em vez de abrir outra em paralelo.
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OutboxRelay.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private rerunRequested = false;

  constructor(
    private readonly store: OutboxStore,
    private readonly publisher: EventPublisher,
    @Inject(OUTBOX_RELAY_OPTIONS) private readonly options: OutboxRelayOptions,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => this.notify(), this.options.pollIntervalMs);
    this.notify();
  }

  async onApplicationShutdown(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
  }

  /** Pede uma rodada de publicação, sem esperar por ela. */
  notify(): void {
    if (this.running) {
      this.rerunRequested = true;
      return;
    }
    this.running = this.drain().finally(() => {
      this.running = undefined;
      if (this.rerunRequested) {
        this.rerunRequested = false;
        this.notify();
      }
    });
  }

  /** Publica até esvaziar o outbox ou até uma falha. Exposto para testes. */
  async drain(): Promise<void> {
    try {
      for (;;) {
        const result = await this.store.publishPending(this.options.batchSize, (event) =>
          this.publisher.publish(event.eventType, event.payload),
        );
        if (result.failed) {
          this.logger.warn('Falha ao publicar evento do outbox; nova tentativa no próximo ciclo');
          return;
        }
        if (result.published < this.options.batchSize) {
          return;
        }
      }
    } catch (error) {
      // Ex.: banco fora do ar. O próximo ciclo do polling tenta de novo.
      this.logger.error(`Ciclo do outbox falhou: ${String(error)}`);
    }
  }
}

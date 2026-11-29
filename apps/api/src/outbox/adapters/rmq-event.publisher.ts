import { Inject, Injectable } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { lastValueFrom } from 'rxjs';
import { EventPublisher } from '../ports/event.publisher';

export const EVENTS_CLIENT = Symbol('EVENTS_CLIENT');
export const PUBLISH_TIMEOUT_MS = Symbol('PUBLISH_TIMEOUT_MS');

@Injectable()
export class RmqEventPublisher extends EventPublisher {
  constructor(
    @Inject(EVENTS_CLIENT) private readonly client: ClientProxy,
    @Inject(PUBLISH_TIMEOUT_MS) private readonly timeoutMs: number,
  ) {
    super();
  }

  async publish(eventType: string, payload: unknown): Promise<void> {
    // emit() resolve quando o broker confirma (ConfirmChannel). Com o broker fora, o
    // amqp-connection-manager guarda a mensagem em memória e a promise fica pendente:
    // o timeout devolve o controle ao relay, que tenta de novo no próximo ciclo.
    // Se a mensagem guardada sair depois, ela duplica, e o worker já trata duplicatas.
    const confirmed = lastValueFrom(this.client.emit(eventType, payload), {
      defaultValue: undefined,
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Broker não confirmou em ${this.timeoutMs}ms`)),
        this.timeoutMs,
      );
    });
    try {
      await Promise.race([confirmed, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}

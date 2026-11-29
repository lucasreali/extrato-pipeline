import { type DynamicModule, Module } from '@nestjs/common';
import { ClientsModule, Transport } from '@nestjs/microservices';
import { type ApiConfig } from '../config/api.config';
import { DrizzleOutboxStore } from './adapters/drizzle-outbox.store';
import {
  EVENTS_CLIENT,
  PUBLISH_TIMEOUT_MS,
  RmqEventPublisher,
} from './adapters/rmq-event.publisher';
import { OUTBOX_RELAY_OPTIONS, OutboxRelay } from './outbox.relay';
import { EventPublisher } from './ports/event.publisher';
import { OutboxStore } from './ports/outbox.store';

@Module({})
// biome-ignore lint/complexity/noStaticOnlyClass: padrão de módulo dinâmico do NestJS
export class OutboxModule {
  static register(config: ApiConfig): DynamicModule {
    return {
      module: OutboxModule,
      imports: [
        ClientsModule.register([
          {
            name: EVENTS_CLIENT,
            transport: Transport.RMQ,
            options: {
              urls: [config.RABBITMQ_URL],
              queue: config.IMPORTS_QUEUE,
              queueOptions: { durable: true },
              // Mensagem gravada em disco pelo broker: sobrevive a restart do RabbitMQ.
              persistent: true,
            },
          },
        ]),
      ],
      providers: [
        OutboxRelay,
        { provide: OutboxStore, useClass: DrizzleOutboxStore },
        { provide: EventPublisher, useClass: RmqEventPublisher },
        { provide: PUBLISH_TIMEOUT_MS, useValue: config.OUTBOX_PUBLISH_TIMEOUT_MS },
        {
          provide: OUTBOX_RELAY_OPTIONS,
          useValue: {
            pollIntervalMs: config.OUTBOX_POLL_INTERVAL_MS,
            batchSize: config.OUTBOX_BATCH_SIZE,
          },
        },
      ],
      exports: [OutboxRelay],
    };
  }
}

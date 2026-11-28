import 'reflect-metadata';
import { inspect } from 'node:util';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type MicroserviceOptions, Transport } from '@nestjs/microservices';
import { loadWorkerConfig } from './config/worker.config';
import { assertTopology } from './messaging/assert-topology';
import { buildImportQueueTopology } from './messaging/import-queue-topology';
import { WorkerModule } from './worker.module';

async function bootstrap(): Promise<void> {
  const config = loadWorkerConfig();
  const topology = buildImportQueueTopology(config.IMPORTS_QUEUE, config.IMPORT_RETRY_DELAYS_MS);
  await assertTopology(config.RABBITMQ_URL, topology);

  const app = await NestFactory.createMicroservice<MicroserviceOptions>(
    WorkerModule.register(config),
    {
      transport: Transport.RMQ,
      options: {
        urls: [config.RABBITMQ_URL],
        queue: config.IMPORTS_QUEUE,
        queueOptions: topology.main.options,
        noAck: false,
        // Um arquivo por vez por worker: escala-se horizontalmente subindo mais workers.
        prefetchCount: 1,
      },
    },
  );

  app.enableShutdownHooks();
  await app.listen();
}

bootstrap().catch((error: unknown) => {
  // O cliente RMQ rejeita com objetos que não são Error: inspect mostra o conteúdo real.
  new Logger('Bootstrap').error(`Falha ao iniciar: ${inspect(error)}`);
  process.exit(1);
});

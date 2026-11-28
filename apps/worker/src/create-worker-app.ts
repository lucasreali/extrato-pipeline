import { type INestMicroservice } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type MicroserviceOptions, Transport } from '@nestjs/microservices';
import { type WorkerConfig } from './config/worker.config';
import { assertTopology } from './messaging/assert-topology';
import { buildImportQueueTopology } from './messaging/import-queue-topology';
import { WorkerModule } from './worker.module';

/** Monta o worker. Usado pelo `main.ts` e pelos testes de integração (mesmo código). */
export async function createWorkerApp(config: WorkerConfig): Promise<INestMicroservice> {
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
  return app;
}

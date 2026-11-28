import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { type MicroserviceOptions, Transport } from '@nestjs/microservices';
import { loadWorkerConfig } from './config/worker.config';
import { WorkerModule } from './worker.module';

async function bootstrap(): Promise<void> {
  const config = loadWorkerConfig();

  const app = await NestFactory.createMicroservice<MicroserviceOptions>(
    WorkerModule.register(config),
    {
      transport: Transport.RMQ,
      options: {
        urls: [config.RABBITMQ_URL],
        queue: config.IMPORTS_QUEUE,
        queueOptions: { durable: true },
        noAck: false,
        // Um arquivo por vez por worker: escala-se horizontalmente subindo mais workers.
        prefetchCount: 1,
      },
    },
  );

  app.enableShutdownHooks();
  await app.listen();
}

void bootstrap();

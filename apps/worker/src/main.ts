import 'reflect-metadata';
import { inspect } from 'node:util';
import { Logger } from '@nestjs/common';
import { loadWorkerConfig } from './config/worker.config';
import { createWorkerApp } from './create-worker-app';

async function bootstrap(): Promise<void> {
  const app = await createWorkerApp(loadWorkerConfig());
  await app.listen();
}

bootstrap().catch((error: unknown) => {
  // O cliente RMQ rejeita com objetos que não são Error: inspect mostra o conteúdo real.
  new Logger('Bootstrap').error(`Falha ao iniciar: ${inspect(error)}`);
  process.exit(1);
});

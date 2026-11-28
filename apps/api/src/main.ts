import 'reflect-metadata';
import { inspect } from 'node:util';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ApiModule } from './api.module';
import { loadApiConfig } from './config/api.config';

async function bootstrap(): Promise<void> {
  const config = loadApiConfig();
  // O body parser padrão só trata JSON/urlencoded: o corpo text/csv chega intacto como stream.
  const app = await NestFactory.create(ApiModule.register(config));
  app.enableShutdownHooks();
  await app.listen(config.PORT);
}

bootstrap().catch((error: unknown) => {
  // O cliente RMQ rejeita com objetos que não são Error: inspect mostra o conteúdo real.
  new Logger('Bootstrap').error(`Falha ao iniciar: ${inspect(error)}`);
  process.exit(1);
});

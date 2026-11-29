import { DatabaseModule } from '@extrato/database';
import { type DynamicModule, Module } from '@nestjs/common';
import { API_CONFIG, type ApiConfig } from './config/api.config';
import { HealthController } from './health/health.controller';
import { ImportsModule } from './imports/imports.module';

@Module({})
// biome-ignore lint/complexity/noStaticOnlyClass: padrão de módulo dinâmico do NestJS
export class ApiModule {
  static register(config: ApiConfig): DynamicModule {
    return {
      module: ApiModule,
      global: true,
      imports: [
        DatabaseModule.register({ connectionString: config.DATABASE_URL }),
        ImportsModule.register(config),
      ],
      controllers: [HealthController],
      providers: [{ provide: API_CONFIG, useValue: config }],
      exports: [API_CONFIG],
    };
  }
}

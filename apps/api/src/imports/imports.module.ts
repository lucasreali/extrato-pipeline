import { type DynamicModule, Module } from '@nestjs/common';
import { ClientsModule, Transport } from '@nestjs/microservices';
import { type ApiConfig } from '../config/api.config';
import { FileStorage } from '../storage/file-storage';
import { LocalFileStorage } from '../storage/local-file-storage';
import { DrizzleImportRepository } from './adapters/drizzle-import.repository';
import { IMPORTS_CLIENT, RmqImportEventPublisher } from './adapters/rmq-import-event.publisher';
import { ImportsController } from './imports.controller';
import { ImportsService } from './imports.service';
import { ImportRepository } from './ports/import.repository';
import { ImportEventPublisher } from './ports/import-event.publisher';
import { PgReportRepository } from './reports/adapters/pg-report.repository';
import { ReportRepository } from './reports/ports/report.repository';
import { ReportsService } from './reports/reports.service';

@Module({})
// biome-ignore lint/complexity/noStaticOnlyClass: padrão de módulo dinâmico do NestJS
export class ImportsModule {
  static register(config: ApiConfig): DynamicModule {
    return {
      module: ImportsModule,
      imports: [
        ClientsModule.register([
          {
            name: IMPORTS_CLIENT,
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
      controllers: [ImportsController],
      providers: [
        ImportsService,
        ReportsService,
        { provide: ReportRepository, useClass: PgReportRepository },
        { provide: FileStorage, useClass: LocalFileStorage },
        { provide: ImportRepository, useClass: DrizzleImportRepository },
        { provide: ImportEventPublisher, useClass: RmqImportEventPublisher },
      ],
    };
  }
}

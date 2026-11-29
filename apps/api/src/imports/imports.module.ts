import { type DynamicModule, Module } from '@nestjs/common';
import { type ApiConfig } from '../config/api.config';
import { OutboxModule } from '../outbox/outbox.module';
import { FileStorage } from '../storage/file-storage';
import { LocalFileStorage } from '../storage/local-file-storage';
import { DrizzleImportRepository } from './adapters/drizzle-import.repository';
import { ImportsController } from './imports.controller';
import { ImportsService } from './imports.service';
import { ImportRepository } from './ports/import.repository';
import { PgReportRepository } from './reports/adapters/pg-report.repository';
import { ReportRepository } from './reports/ports/report.repository';
import { ReportsService } from './reports/reports.service';

@Module({})
// biome-ignore lint/complexity/noStaticOnlyClass: padrão de módulo dinâmico do NestJS
export class ImportsModule {
  static register(config: ApiConfig): DynamicModule {
    return {
      module: ImportsModule,
      imports: [OutboxModule.register(config)],
      controllers: [ImportsController],
      providers: [
        ImportsService,
        ReportsService,
        { provide: ReportRepository, useClass: PgReportRepository },
        { provide: FileStorage, useClass: LocalFileStorage },
        { provide: ImportRepository, useClass: DrizzleImportRepository },
      ],
    };
  }
}

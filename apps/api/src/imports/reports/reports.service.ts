import { type Writable } from 'node:stream';
import { Injectable } from '@nestjs/common';
import { ImportNotFoundError } from '../import';
import { ImportRepository } from '../ports/import.repository';
import { type ImportReport, ReportNotReadyError } from './import-report';
import { ReportRepository } from './ports/report.repository';

@Injectable()
export class ReportsService {
  constructor(
    private readonly imports: ImportRepository,
    private readonly reports: ReportRepository,
  ) {}

  async getSummary(importId: string): Promise<ImportReport> {
    await this.ensureReady(importId);
    return this.reports.getSummary(importId);
  }

  /**
   * Valida antes de começar a escrever: depois que o primeiro byte do CSV sai,
   * não dá mais para responder 404 ou 409.
   */
  async ensureReady(importId: string): Promise<void> {
    const found = await this.imports.findById(importId);
    if (!found) {
      throw new ImportNotFoundError(importId);
    }
    // Relatório de importação incompleta seria enganoso: os totais ainda vão mudar.
    if (found.status !== 'completed') {
      throw new ReportNotReadyError(importId, found.status);
    }
  }

  async streamCsv(importId: string, destination: Writable): Promise<void> {
    await this.reports.streamCsv(importId, destination);
  }
}

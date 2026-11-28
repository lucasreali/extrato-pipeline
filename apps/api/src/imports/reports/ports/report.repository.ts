import { type Writable } from 'node:stream';
import { type ImportReport } from '../import-report';

export abstract class ReportRepository {
  abstract getSummary(importId: string): Promise<ImportReport>;
  /** Escreve o relatório detalhado (mês × categoria × moeda) em CSV, em stream. */
  abstract streamCsv(importId: string, destination: Writable): Promise<void>;
}

import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { type Import, ImportNotFoundError } from '../import';
import { type ImportRepository } from '../ports/import.repository';
import { type ImportReport, ReportNotReadyError } from './import-report';
import { ReportRepository } from './ports/report.repository';
import { ReportsService } from './reports.service';

class StubReportRepository extends ReportRepository {
  calls = 0;
  async getSummary(importId: string): Promise<ImportReport> {
    this.calls++;
    return {
      importId,
      totals: { transactions: 0, creditsBrlCents: 0, debitsBrlCents: 0, netBrlCents: 0 },
      byMonth: [],
      byCategory: [],
      byCurrency: [],
    };
  }
  async streamCsv(): Promise<void> {
    this.calls++;
  }
}

function setup(status: Import['status'] | null) {
  const imports = {
    findById: async () => (status ? ({ id: 'x', status } as Import) : null),
  } as unknown as ImportRepository;
  const reports = new StubReportRepository();
  return { service: new ReportsService(imports, reports), reports };
}

describe('ReportsService', () => {
  it('gera o relatório de importação concluída', async () => {
    const { service, reports } = setup('completed');

    await expect(service.getSummary('x')).resolves.toMatchObject({ importId: 'x' });
    expect(reports.calls).toBe(1);
  });

  it.each(['pending', 'processing', 'retrying', 'failed'] as const)(
    'recusa relatório de importação %s (totais ainda incompletos ou inválidos)',
    async (status) => {
      const { service, reports } = setup(status);

      await expect(service.getSummary('x')).rejects.toBeInstanceOf(ReportNotReadyError);
      expect(reports.calls).toBe(0);
    },
  );

  it('responde não encontrado para id desconhecido', async () => {
    const { service } = setup(null);

    await expect(service.ensureReady('x')).rejects.toBeInstanceOf(ImportNotFoundError);
  });

  it('delega a exportação CSV ao repositório', async () => {
    const { service, reports } = setup('completed');

    await service.streamCsv('x', new Writable({ write: (_c, _e, done) => done() }));

    expect(reports.calls).toBe(1);
  });
});

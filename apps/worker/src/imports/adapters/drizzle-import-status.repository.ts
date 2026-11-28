import { DATABASE, type Database, imports } from '@extrato/database';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { type ImportCounters } from '../imported-transaction';
import { ImportStatusRepository } from '../ports/import-status.repository';

@Injectable()
export class DrizzleImportStatusRepository extends ImportStatusRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {
    super();
  }

  async markProcessing(importId: string): Promise<boolean> {
    const updated = await this.db
      .update(imports)
      .set({ status: 'processing', startedAt: new Date() })
      .where(and(eq(imports.id, importId), eq(imports.status, 'pending')))
      .returning({ id: imports.id });

    return updated.length > 0;
  }

  async updateProgress(importId: string, counters: ImportCounters): Promise<void> {
    await this.db.update(imports).set(counters).where(eq(imports.id, importId));
  }

  async markCompleted(importId: string, counters: ImportCounters): Promise<void> {
    await this.db
      .update(imports)
      .set({ ...counters, status: 'completed', finishedAt: new Date() })
      .where(eq(imports.id, importId));
  }

  async markFailed(
    importId: string,
    errorMessage: string,
    counters: ImportCounters,
  ): Promise<void> {
    await this.db
      .update(imports)
      .set({ ...counters, status: 'failed', errorMessage, finishedAt: new Date() })
      .where(eq(imports.id, importId));
  }
}

import { type Database, imports } from '@extrato/database';
import { and, eq, inArray } from 'drizzle-orm';
import { ImportReplayRepository, type ReplayReadiness } from '../ports/import-replay.repository';

export class DrizzleImportReplayRepository extends ImportReplayRepository {
  constructor(private readonly db: Database) {
    super();
  }

  async prepareForReplay(importId: string): Promise<ReplayReadiness> {
    // Os contadores (checkpoint) ficam como estão: o worker retoma após a última linha gravada.
    const reset = await this.db
      .update(imports)
      .set({ status: 'pending', errorMessage: null, finishedAt: null, processingToken: null })
      .where(and(eq(imports.id, importId), inArray(imports.status, ['failed', 'pending'])))
      .returning({ id: imports.id });
    if (reset.length > 0) {
      return 'ready';
    }

    const [current] = await this.db
      .select({ status: imports.status })
      .from(imports)
      .where(eq(imports.id, importId));
    if (!current) return 'not-found';
    return current.status === 'completed' ? 'finished' : 'busy';
  }
}

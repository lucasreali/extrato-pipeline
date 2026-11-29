import { DATABASE, type Database, imports } from '@extrato/database';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, type SQL, sql } from 'drizzle-orm';
import { type ImportClaim, type ImportCounters } from '../imported-transaction';
import { ImportStatusRepository } from '../ports/import-status.repository';
import { INSERT_SUMMARY_SQL } from './summary-queries';

@Injectable()
export class DrizzleImportStatusRepository extends ImportStatusRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {
    super();
  }

  async claim(importId: string): Promise<ImportClaim | null> {
    const [claimed] = await this.db
      .update(imports)
      .set({
        status: 'processing',
        processingToken: sql`gen_random_uuid()`,
        attempts: sql`${imports.attempts} + 1`,
        startedAt: sql`coalesce(${imports.startedAt}, now())`,
      })
      .where(
        and(
          eq(imports.id, importId),
          inArray(imports.status, ['pending', 'retrying', 'processing']),
        ),
      )
      .returning({
        token: imports.processingToken,
        attempt: imports.attempts,
        totalRows: imports.totalRows,
        validRows: imports.validRows,
        invalidRows: imports.invalidRows,
      });

    if (!claimed?.token) {
      return null;
    }
    const { token, attempt, ...checkpoint } = claimed;
    return { importId, token, attempt, checkpoint };
  }

  /**
   * Conclui e calcula o resumo dos relatórios na mesma transação: "completed" e "resumo
   * existe" nunca divergem. Se outra tentativa assumiu (token mudou), nada é gravado.
   */
  async markCompleted(claim: ImportClaim, counters: ImportCounters): Promise<void> {
    await this.db.transaction(async (tx) => {
      const finished = await tx
        .update(imports)
        .set({
          ...counters,
          status: 'completed',
          errorMessage: null,
          finishedAt: new Date(),
          processingToken: null,
        })
        .where(this.ownedBy(claim))
        .returning({ id: imports.id });
      if (finished.length === 0) {
        return;
      }
      await tx.execute(withImportId(INSERT_SUMMARY_SQL, claim.importId));
    });
  }

  async markRetrying(claim: ImportClaim, errorMessage: string): Promise<void> {
    await this.db
      .update(imports)
      .set({ status: 'retrying', errorMessage })
      .where(this.ownedBy(claim));
  }

  async markFailed(claim: ImportClaim, errorMessage: string): Promise<void> {
    await this.finish(claim, { status: 'failed', errorMessage });
  }

  private async finish(
    claim: ImportClaim,
    values: Partial<typeof imports.$inferInsert>,
  ): Promise<void> {
    await this.db
      .update(imports)
      .set({ ...values, finishedAt: new Date(), processingToken: null })
      .where(this.ownedBy(claim));
  }

  /** Fencing: só a tentativa dona do token atual altera o estado. */
  private ownedBy(claim: ImportClaim) {
    return and(eq(imports.id, claim.importId), eq(imports.processingToken, claim.token));
  }
}

/**
 * O SQL do resumo usa `$1` para o id (assim o script de EXPLAIN o executa com o driver `pg`).
 * Aqui cada `$1` vira um parâmetro do Drizzle: o id nunca é concatenado ao texto do SQL.
 */
function withImportId(text: string, importId: string): SQL {
  return sql.join(
    text.split('$1').map((part) => sql.raw(part)),
    sql`${importId}`,
  );
}

import { DATABASE, type Database, type ImportRow, importErrors, imports } from '@extrato/database';
import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gt } from 'drizzle-orm';
import { type Import, type ImportErrorsPage, type NewImport, type PageRequest } from '../import';
import { ImportRepository } from '../ports/import.repository';

@Injectable()
export class DrizzleImportRepository extends ImportRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {
    super();
  }

  async create(newImport: NewImport): Promise<Import> {
    const [created] = await this.db.insert(imports).values(newImport).returning();
    if (!created) {
      throw new Error('INSERT em imports não retornou linha');
    }
    return toImport(created);
  }

  async findById(importId: string): Promise<Import | null> {
    const [found] = await this.db.select().from(imports).where(eq(imports.id, importId));
    return found ? toImport(found) : null;
  }

  /**
   * Paginação keyset: `WHERE id > cursor ORDER BY id LIMIT n`, servida pelo índice
   * (import_id, id). Custo constante por página, ao contrário de OFFSET, que lê e
   * descarta todas as linhas anteriores.
   */
  async findErrors(importId: string, page: PageRequest): Promise<ImportErrorsPage> {
    // Busca um a mais para saber se existe próxima página sem um COUNT(*).
    const rows = await this.db
      .select({
        id: importErrors.id,
        rowNumber: importErrors.rowNumber,
        field: importErrors.field,
        value: importErrors.value,
        reason: importErrors.reason,
      })
      .from(importErrors)
      .where(and(eq(importErrors.importId, importId), gt(importErrors.id, page.afterId)))
      .orderBy(asc(importErrors.id))
      .limit(page.limit + 1);

    const hasMore = rows.length > page.limit;
    const items = rows.slice(0, page.limit);
    const last = items.at(-1);
    return {
      items: items.map(({ id: _id, ...error }) => error),
      nextCursor: hasMore && last ? String(last.id) : null,
    };
  }

  async markFailed(importId: string, errorMessage: string): Promise<void> {
    await this.db
      .update(imports)
      .set({ status: 'failed', errorMessage, finishedAt: new Date() })
      .where(eq(imports.id, importId));
  }
}

/** Não vaza detalhes internos (storage_key, token de fencing) para fora da camada de dados. */
function toImport({ storageKey: _storageKey, processingToken: _token, ...row }: ImportRow): Import {
  return row;
}

import {
  DATABASE,
  type Database,
  type ImportRow,
  importErrors,
  imports,
  outboxEvents,
} from '@extrato/database';
import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gt } from 'drizzle-orm';
import { type NewOutboxEvent } from '../../outbox/outbox-event';
import { type Import, type ImportErrorsPage, type NewImport, type PageRequest } from '../import';
import { ImportRepository } from '../ports/import.repository';

@Injectable()
export class DrizzleImportRepository extends ImportRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {
    super();
  }

  /**
   * Outbox transacional: importação e evento entram juntos ou nenhum entra. Não existe
   * mais o caso "gravei a importação mas não consegui enfileirar".
   */
  async createWithEvent(newImport: NewImport, event: NewOutboxEvent): Promise<Import> {
    return this.db.transaction(async (tx) => {
      const [created] = await tx.insert(imports).values(newImport).returning();
      if (!created) {
        throw new Error('INSERT em imports não retornou linha');
      }
      await tx.insert(outboxEvents).values(event);
      return toImport(created);
    });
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
}

/** Não vaza detalhes internos (storage_key, token de fencing) para fora da camada de dados. */
function toImport({ storageKey: _storageKey, processingToken: _token, ...row }: ImportRow): Import {
  return row;
}

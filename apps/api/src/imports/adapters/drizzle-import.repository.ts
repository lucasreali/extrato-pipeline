import { DATABASE, type Database, type ImportRow, imports } from '@extrato/database';
import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { type Import, type NewImport } from '../import';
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

  async markFailed(importId: string, errorMessage: string): Promise<void> {
    await this.db
      .update(imports)
      .set({ status: 'failed', errorMessage, finishedAt: new Date() })
      .where(eq(imports.id, importId));
  }
}

/** Não vaza detalhes de armazenamento (storage_key) para fora da camada de dados. */
function toImport({ storageKey: _storageKey, ...row }: ImportRow): Import {
  return row;
}

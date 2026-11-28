import { type Import, type ImportErrorsPage, type NewImport, type PageRequest } from '../import';

export abstract class ImportRepository {
  abstract create(newImport: NewImport): Promise<Import>;
  abstract findById(importId: string): Promise<Import | null>;
  abstract markFailed(importId: string, errorMessage: string): Promise<void>;
  abstract findErrors(importId: string, page: PageRequest): Promise<ImportErrorsPage>;
}

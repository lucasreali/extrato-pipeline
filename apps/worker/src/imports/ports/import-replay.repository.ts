/**
 * - `ready`: a importação estava `failed` (ou `pending` de um reprocessamento interrompido)
 *   e agora está `pending`, pronta para receber o evento de novo.
 * - `finished`: já foi concluída; o evento da DLQ é obsoleto.
 * - `busy`: está sendo processada ou aguardando retentativa; não mexemos.
 * - `not-found`: a importação não existe mais.
 */
export type ReplayReadiness = 'ready' | 'finished' | 'busy' | 'not-found';

export abstract class ImportReplayRepository {
  /** Prepara a importação para reprocessar, mantendo o checkpoint (retoma de onde parou). */
  abstract prepareForReplay(importId: string): Promise<ReplayReadiness>;
}
